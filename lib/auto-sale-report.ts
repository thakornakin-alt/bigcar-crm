import { createHash, randomUUID } from "crypto";
import * as XLSX from "xlsx";
import { compareAndSwapJsonStore, jsonStoreInfo, readJsonStoreSnapshot } from "@/lib/json-store";
import { pushLineReport } from "@/lib/line";

export type AutoSaleMode = "test" | "live";
export type AutoSalePaymentType = "ซื้อสด" | "ไฟแนนซ์";
export type AutoSaleCase = {
  id: string;
  customerName: string;
  plate: string;
  normalizedPlate: string;
  paymentType: AutoSalePaymentType;
  ownerUserId: string;
  ownerDisplayName: string;
  lineGroupId: string;
  enabled: boolean;
  maxPrice?: number;
  preventDuplicate: boolean;
  createdAt: string;
  updatedAt: string;
  revision: number;
};

export type AutoSaleTiming = {
  emailReceivedMs: number;
  fileDownloadedMs: number;
  parsedMs: number;
  matchedMs: number;
  submittedMs: number;
  deliveryConfirmedMs: number;
};

export type AutoSaleDelivery = {
  id: string;
  idempotencyKey: string;
  caseId: string;
  sourceMessageId: string;
  sourceAttachment: string;
  plate: string;
  price: number;
  mode: AutoSaleMode;
  status: "processing" | "test_confirmed" | "sent" | "blocked" | "failed";
  message: string;
  timings: AutoSaleTiming;
  errorCode?: string;
  createdAt: string;
};

export type RtPriceRow = {
  plate: string;
  normalizedPlate: string;
  price: number;
  status: string;
  seller: string;
  location: string;
};

type AutoSaleStore = {
  version: 1;
  mode: AutoSaleMode;
  emergencyStop: boolean;
  cases: Record<string, AutoSaleCase>;
  deliveries: Record<string, AutoSaleDelivery>;
  updatedAt: string;
};

const STORE_FILE = "auto-sale-report-v1.json";
const EMPTY: AutoSaleStore = { version: 1, mode: "test", emergencyStop: true, cases: {}, deliveries: {}, updatedAt: "" };

export function normalizeAutoSalePlate(value: string) {
  return String(value || "").normalize("NFKC").replace(/[\s\-.]/g, "").toUpperCase();
}

function text(value: unknown) { return String(value ?? "").trim(); }
function normalizedHeader(value: unknown) { return text(value).toLowerCase().replace(/[\s()/_\-.]/g, ""); }
function money(value: unknown) {
  const cleaned = text(value).replace(/[^\d.\-]/g, "");
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function pickHeader(headers: string[], aliases: string[]) {
  const normalizedAliases = new Set(aliases.map(normalizedHeader));
  return headers.find((header) => normalizedAliases.has(normalizedHeader(header)));
}

export function parseAutoSaleRtWorkbook(buffer: Buffer) {
  const workbook = XLSX.read(buffer, { type: "buffer", cellDates: false });
  let best: RtPriceRow[] = [];
  for (const sheetName of workbook.SheetNames) {
    if (/delay\s*7|ประมูล/i.test(sheetName)) continue;
    const sheet = workbook.Sheets[sheetName];
    for (let headerRow = 0; headerRow < 12; headerRow += 1) {
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "", range: headerRow });
      if (!rows.length) continue;
      const headers = Object.keys(rows[0]);
      const plateKey = pickHeader(headers, ["ทะเบียน", "ทะเบียนรถ", "plate", "licenseplate", "regno", "เลขทะเบียน"]);
      const priceKey = pickHeader(headers, ["ราคาเสนอขายRT", "ราคา RT", "ราคาrt", "ราคามาตรฐาน", "rtprice"]);
      if (!plateKey || !priceKey) continue;
      const statusKey = pickHeader(headers, ["สถานะ", "กลุ่มสถานะ", "status"]);
      const sellerKey = pickHeader(headers, ["ชื่อผู้ขาย", "ผู้ขาย", "seller"]);
      const locationKey = pickHeader(headers, ["Location", "สถานที่", "location"]);
      const parsed = rows.flatMap((row) => {
        const plate = text(row[plateKey]);
        const price = money(row[priceKey]);
        if (!plate || price === null) return [];
        return [{
          plate,
          normalizedPlate: normalizeAutoSalePlate(plate),
          price,
          status: statusKey ? text(row[statusKey]) : "",
          seller: sellerKey ? text(row[sellerKey]) : "",
          location: locationKey ? text(row[locationKey]) : ""
        }];
      });
      if (parsed.length > best.length) best = parsed;
    }
  }
  return best;
}

export function isAutoSaleRtRowEligible(row: RtPriceRow) {
  const state = `${row.status} ${row.seller} ${row.location}`.toLowerCase();
  return !/(จอง|ขายแล้ว|sold|auction|ประมูล)/i.test(state);
}

export function buildAutoSaleMessage(item: AutoSaleCase, price: number) {
  const amount = new Intl.NumberFormat("th-TH", { maximumFractionDigits: 0 }).format(price);
  return [
    "ช่องทางขาย : Retail ทีมบางนา",
    `ชื่อ-นามสกุล : ${item.customerName}`,
    `ทะเบียนรถ :  ${item.plate}`,
    `ราคามาตรฐาน : ${amount}`,
    `ราคาขาย :  ${amount}`,
    `ช่องทางชำระเงิน :${item.paymentType}`,
    "เซลส์เจ้าของเคส : บิ๊ก ฐากร"
  ].join("\n");
}

function idempotencyKey(input: { caseId: string; messageId: string; attachment: string; normalizedPlate: string }) {
  return createHash("sha256").update([input.caseId, input.messageId, input.attachment, input.normalizedPlate].join("|")).digest("hex");
}

async function mutateStore(mutator: (store: AutoSaleStore) => void) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const snapshot = await readJsonStoreSnapshot(STORE_FILE, EMPTY);
    const next: AutoSaleStore = structuredClone(snapshot.data);
    mutator(next);
    next.updatedAt = new Date().toISOString();
    const saved = await compareAndSwapJsonStore(STORE_FILE, next, snapshot.revision);
    if (saved.updated) return next;
  }
  throw new Error("AUTO_SALE_STORE_CONFLICT");
}

export async function getAutoSaleDashboard() {
  const snapshot = await readJsonStoreSnapshot(STORE_FILE, EMPTY);
  return {
    ...snapshot.data,
    cases: Object.values(snapshot.data.cases).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    deliveries: Object.values(snapshot.data.deliveries).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100),
    storage: jsonStoreInfo(),
    liveAllowed: process.env.AUTO_SALE_REPORT_LIVE_ENABLED === "true" && process.env.VERCEL_ENV !== "preview"
  };
}

export async function saveAutoSaleCase(input: Omit<AutoSaleCase, "id" | "normalizedPlate" | "createdAt" | "updatedAt" | "revision"> & { id?: string }) {
  const now = new Date().toISOString();
  const id = text(input.id) || randomUUID();
  let saved!: AutoSaleCase;
  await mutateStore((store) => {
    const current = store.cases[id];
    saved = {
      ...input,
      id,
      customerName: text(input.customerName),
      plate: text(input.plate),
      normalizedPlate: normalizeAutoSalePlate(input.plate),
      lineGroupId: text(input.lineGroupId),
      maxPrice: Number.isFinite(input.maxPrice) && Number(input.maxPrice) > 0 ? Number(input.maxPrice) : undefined,
      preventDuplicate: input.preventDuplicate !== false,
      createdAt: current?.createdAt || now,
      updatedAt: now,
      revision: (current?.revision || 0) + 1
    };
    if (!saved.customerName || !saved.normalizedPlate) throw new Error("กรุณาระบุชื่อลูกค้าและทะเบียนรถ");
    store.cases[id] = saved;
  });
  return saved;
}

export async function deleteAutoSaleCase(id: string, ownerUserId: string, admin: boolean) {
  await mutateStore((store) => {
    const current = store.cases[id];
    if (!current) throw new Error("ไม่พบเคส");
    if (!admin && current.ownerUserId !== ownerUserId) throw new Error("FORBIDDEN");
    delete store.cases[id];
  });
}

export async function setAutoSaleSystem(input: { mode?: AutoSaleMode; emergencyStop?: boolean }) {
  let result!: Pick<AutoSaleStore, "mode" | "emergencyStop">;
  await mutateStore((store) => {
    if (input.mode) {
      if (input.mode === "live" && (process.env.AUTO_SALE_REPORT_LIVE_ENABLED !== "true" || process.env.VERCEL_ENV === "preview")) {
        throw new Error("Live Mode ยังไม่เปิดใช้งานในสภาพแวดล้อมนี้");
      }
      store.mode = input.mode;
    }
    if (typeof input.emergencyStop === "boolean") store.emergencyStop = input.emergencyStop;
    result = { mode: store.mode, emergencyStop: store.emergencyStop };
  });
  return result;
}

export async function processAutoSalePrices(input: {
  rows: RtPriceRow[];
  messageId: string;
  attachment: string;
  emailReceivedMs: number;
  fileDownloadedMs: number;
  parsedMs: number;
  now?: () => number;
}) {
  const now = input.now || Date.now;
  const snapshot = await readJsonStoreSnapshot(STORE_FILE, EMPTY);
  const priceMap = new Map(input.rows.filter(isAutoSaleRtRowEligible).map((row) => [row.normalizedPlate, row]));
  const matchedAt = now();
  const results: AutoSaleDelivery[] = [];
  for (const item of Object.values(snapshot.data.cases).filter((candidate) => candidate.enabled)) {
    const row = priceMap.get(item.normalizedPlate);
    if (!row) continue;
    const key = idempotencyKey({ caseId: item.id, messageId: input.messageId, attachment: input.attachment, normalizedPlate: item.normalizedPlate });
    const currentSnapshot = await readJsonStoreSnapshot(STORE_FILE, EMPTY);
    if (currentSnapshot.data.deliveries[key]) { results.push(currentSnapshot.data.deliveries[key]); continue; }
    if (item.preventDuplicate) {
      const earlier = Object.values(currentSnapshot.data.deliveries).find((delivery) =>
        delivery.caseId === item.id && delivery.price === row.price && ["test_confirmed", "sent"].includes(delivery.status)
      );
      if (earlier) { results.push(earlier); continue; }
    }
    const submittedAt = now();
    let status: AutoSaleDelivery["status"] = "blocked";
    let errorCode = "";
    const message = buildAutoSaleMessage(item, row.price);
    const reservation: AutoSaleDelivery = {
      id: randomUUID(), idempotencyKey: key, caseId: item.id, sourceMessageId: input.messageId,
      sourceAttachment: input.attachment, plate: item.plate, price: row.price, mode: currentSnapshot.data.mode,
      status: "processing", message, createdAt: new Date().toISOString(),
      timings: { emailReceivedMs: input.emailReceivedMs, fileDownloadedMs: input.fileDownloadedMs, parsedMs: input.parsedMs, matchedMs: matchedAt, submittedMs: submittedAt, deliveryConfirmedMs: 0 }
    };
    let reserved = false;
    await mutateStore((store) => {
      if (!store.deliveries[key]) { store.deliveries[key] = reservation; reserved = true; }
    });
    if (!reserved) {
      const latest = await readJsonStoreSnapshot(STORE_FILE, EMPTY);
      if (latest.data.deliveries[key]) results.push(latest.data.deliveries[key]);
      continue;
    }
    if (currentSnapshot.data.emergencyStop) errorCode = "emergency_stop";
    else if (item.maxPrice && row.price > item.maxPrice) errorCode = "price_over_limit";
    else if (snapshot.data.mode === "test") status = "test_confirmed";
    else if (process.env.AUTO_SALE_REPORT_LIVE_ENABLED !== "true" || process.env.VERCEL_ENV === "preview") errorCode = "live_mode_disabled";
    else {
      try {
        // Reuse the exact LINE report transport used by Sales Report. Auto Sale
        // has no attachments, so this sends the prepared report as one text push.
        await pushLineReport(item.lineGroupId, message, []);
        status = "sent";
      } catch (error) {
        status = "failed";
        errorCode = error instanceof Error ? error.message : "line_delivery_failed";
      }
    }
    const confirmedAt = now();
    const delivery: AutoSaleDelivery = {
      id: reservation.id, idempotencyKey: key, caseId: item.id, sourceMessageId: input.messageId,
      sourceAttachment: input.attachment, plate: item.plate, price: row.price, mode: snapshot.data.mode,
      status, message, errorCode: errorCode || undefined, createdAt: new Date().toISOString(),
      timings: {
        emailReceivedMs: input.emailReceivedMs,
        fileDownloadedMs: input.fileDownloadedMs,
        parsedMs: input.parsedMs,
        matchedMs: matchedAt,
        submittedMs: submittedAt,
        deliveryConfirmedMs: confirmedAt
      }
    };
    await mutateStore((store) => { store.deliveries[key] = delivery; });
    results.push(delivery);
  }
  return { results, eligibleRows: priceMap.size, matchedAt };
}

export const autoSaleReportPolicy = { storeFile: STORE_FILE, previewCanSendLive: false };
