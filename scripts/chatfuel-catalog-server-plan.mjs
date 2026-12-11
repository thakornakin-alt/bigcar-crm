import * as XLSX from "xlsx";
import { createHash } from "node:crypto";
import { summarizeServerCatalogPlan, planCatalogPause } from "./chatfuel-catalog-preview.mjs";

const rt = "ราคาเสนอขายRT";
const crmStockFields = {
  plate: "Plate", brand: "Brand", model: "Model", year: "ปีจดทะเบียน", color: "Color",
  gear: "Gear", mileage: "Mileage", parkingLocation: "ParkingLocation", vehicleGroup: "VehicleGroup",
  status: "Status", pdiNote: "PdiNote", importedAt: "ImportedAt"
};
const cancelled = new Set(["deleted", "send_cancelled", "cancelled", "ยกเลิก"]);
const sender = "sirinada.p@tgh.co.th";
const excludedMail = /(?:rt\s*price\s*delay|delay\s*7\s*days)/i;
const readyStatus = /^(?:รอขาย|พร้อมขาย|รอขาย-ลาน)$/;
const normalizePlate = value => String(value ?? "").trim().normalize("NFKC").toUpperCase()
  .replace(/\s*(?:กทม\.?|กรุงเทพ(?:มหานคร)?)\s*$/i, "").replace(/[.\-_/\\\s]+/g, "");
const text = value => String(value ?? "").trim().normalize("NFKC");

export class CatalogSourceFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}

function indexed(rows, column = "plate") {
  if (!Array.isArray(rows) || !rows.length) throw new CatalogSourceFailure("stock-incomplete");
  const index = new Map();
  for (const row of rows) {
    const plate = normalizePlate(row[column]);
    if (!plate || index.has(plate)) throw new CatalogSourceFailure("stock-duplicate-or-missing-plate");
    index.set(plate, row);
  }
  return index;
}

function importedTime(value) {
  const raw = text(value);
  const local = raw.match(/^(\d{4}-\d{2}-\d{2}) (\d{1,2}):(\d{2}:\d{2})$/);
  return Date.parse(local ? `${local[1]}T${local[2].padStart(2, "0")}:${local[3]}+07:00` : raw);
}

function exactStock(left, right) {
  return left.size === right.size && [...left].every(([key, row]) =>
    right.has(key) && text(right.get(key).status) === text(row.status));
}

export function parseConfirmedRt(bytes) {
  const book = XLSX.read(bytes, { type: "buffer" });
  const candidates = [];
  const label = value => text(value).toLowerCase().replace(/\s+/g, "");
  for (const name of book.SheetNames) {
    if (excludedMail.test(name)) continue;
    const rows = XLSX.utils.sheet_to_json(book.Sheets[name], { header: 1, defval: "" });
    for (let offset = 0; offset < Math.min(12, rows.length); offset++) {
      const headings = rows[offset].map(label);
      const plate = headings.findIndex(value => ["ทะเบียน", "ทะเบียนรถ", "plate"].includes(value));
      const price = headings.indexOf(label(rt));
      const status = headings.findIndex(value => ["status", "สถานะ", "สถานะรถ"].includes(value));
      const pdi = headings.findIndex(value => ["หมายเหตุpdi", "pdinote", "pdi"].includes(value));
      if (plate < 0 || price < 0 || status < 0 || pdi < 0) continue;
      if (headings.lastIndexOf(label(rt)) !== price) throw new CatalogSourceFailure("rt-column-ambiguous");
      const eligibleRows = rows.slice(offset + 1).filter(row => text(row[plate]))
        .map(row => ({ plate: row[plate], status: row[status], price: row[price], pdiNote: row[pdi] }));
      if (eligibleRows.length) candidates.push(indexed(eligibleRows));
      break;
    }
  }
  if (candidates.length !== 1) throw new CatalogSourceFailure("rt-workbook-unverified");
  return candidates[0];
}

async function gmailJson(url, token, fetchImpl) {
  try {
    const r = await fetchImpl(url, { method: "GET", headers: { Authorization: `Bearer ${token}` },
      redirect: "error", signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error();
    return await r.json();
  } catch {
    throw new CatalogSourceFailure("gmail-unavailable");
  }
}

// Direct imports have no staging checksum. Match exact confirmed filename, inventory
// plates and statuses, and accept only one distinct attachment within the import window.
export async function findServerRt({ token, marker, stock, staging, fetchImpl = fetch }) {
  const importedAt = Date.parse(marker.updatedAt);
  const name = String(marker.sourceName ?? "").trim();
  if (!token || !/^[^"\r\n\\/]+\.(?:xlsx|xls|csv)$/i.test(name) || excludedMail.test(name)) {
    throw new CatalogSourceFailure("rt-import-provenance-missing");
  }
  const confirmed = staging?.items?.find(item => item.id === staging.latestConfirmedId);
  const checksum = confirmed?.status === "Confirmed" && confirmed.source === "gmail" &&
    confirmed.fileName === name && Math.abs(Date.parse(confirmed.confirmedAt) - importedAt) <= 120_000
    ? confirmed.checksum : null;
  if (checksum && !/^[a-f0-9]{64}$/.test(checksum)) throw new CatalogSourceFailure("rt-checksum-invalid");
  const base = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
  const epoch = Math.floor(importedAt / 1000);
  const query = new URLSearchParams({
    q: `from:${sender} after:${epoch - 172800} before:${epoch + 1} has:attachment filename:"${name}"`,
    maxResults: "25"
  });
  const list = await gmailJson(`${base}?${query}`, token, fetchImpl);
  if (list.nextPageToken) throw new CatalogSourceFailure("rt-workbook-ambiguous");
  const matches = new Map();
  for (const message of list.messages ?? []) {
    const uri = `${base}/${encodeURIComponent(message.id)}`;
    const result = await gmailJson(`${uri}?format=full`, token, fetchImpl);
    const headers = result.payload?.headers ?? [];
    const subject = headers.find(header => header.name.toLowerCase() === "subject")?.value ?? "";
    const from = headers.find(header => header.name.toLowerCase() === "from")?.value ?? "";
    const mailbox = (from.match(/<([^>]+)>$/)?.[1] ?? from).trim().toLowerCase();
    const received = Number(result.internalDate);
    if (excludedMail.test(subject) || !/(pricing|pricig|status update|new format)/i.test(subject) ||
        mailbox !== sender || !Number.isFinite(received) || received > importedAt ||
        received < importedAt - 48 * 3600_000) continue;
    const parts = [result.payload];
    while (parts.length) {
      const part = parts.pop();
      parts.push(...(part?.parts ?? []));
      if (part?.filename !== name) continue;
      const body = part.body ?? {};
      const attachment = body.attachmentId
        ? await gmailJson(`${uri}/attachments/${encodeURIComponent(body.attachmentId)}`, token, fetchImpl) : body;
      if (!attachment.data) continue;
      const bytes = Buffer.from(attachment.data, "base64url");
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (checksum && checksum !== digest) continue;
      const workbook = parseConfirmedRt(bytes);
      if (exactStock(stock, workbook)) matches.set(digest, workbook);
    }
  }
  if (matches.size !== 1) throw new CatalogSourceFailure("rt-workbook-unverified");
  return [...matches.values()][0];
}

function reservationsFrom(feeds) {
  const byPlate = {};
  for (const [source, rows, classify] of feeds) {
    if (!Array.isArray(rows)) throw new CatalogSourceFailure(`source-unavailable:${source}`);
    for (const row of rows) {
      if (!row || typeof row !== "object") throw new CatalogSourceFailure(`invalid-booking:${source}`);
      if (!classify(row)) continue;
      const plate = normalizePlate(row.plate ?? row.plateNormalized);
      if (!plate) throw new CatalogSourceFailure(`invalid-booking:${source}`);
      byPlate[plate] ??= { active: true, plateNormalized: plate, source };
    }
  }
  return { byPlate };
}

export async function planCrmServerCatalog({
  readMarker, readSnapshot, readImportIntegrity, readColumns, readStore, readOriginal, saveSnapshot,
  readCatalog, identitySecret, botID, reviews = [], now = Date.now
}) {
  const [marker, integrity, snapshot] = await Promise.all([readMarker(), readImportIntegrity(), readSnapshot()]);
  const time = now();
  if (!marker?.version || marker.version === "missing" || !Number.isFinite(Date.parse(marker.updatedAt)) ||
      Date.parse(marker.updatedAt) > time || time - Date.parse(marker.updatedAt) > 48 * 3600_000) {
    throw new CatalogSourceFailure("stock-stale-or-unconfirmed");
  }
  if (integrity?.status !== "complete" || integrity.sourceName !== marker.sourceName ||
      integrity.completedAt > marker.updatedAt) throw new CatalogSourceFailure("stock-import-incomplete");
  const [rows, booking, sales, delivery, line, v2, staging, catalog] = await Promise.all([
    readColumns("StockInventory", crmStockFields, ["vehicleGroup"]),
    readColumns("BookingReports", { plate: "Plate", status: "Status" }),
    readColumns("SalesReports", { plate: "Plate", status: "Status" }),
    readStore("booking-delivery.json"), readStore("line-reservations.json"),
    readStore("realtime-booking-v2.json"), readStore("stock-import-staging.json"), readCatalog()
  ]);
  const stock = indexed(rows);
  if (rows.length !== integrity.persistedTotal || rows.length !== integrity.expectedTotal ||
      rows.some(row => Math.abs(importedTime(row.importedAt) - Date.parse(marker.updatedAt)) > 120_000 ||
        !Number.isFinite(importedTime(row.importedAt)))) throw new CatalogSourceFailure("inventory-version-mismatch");
  if (snapshot?.version === marker.version) {
    const saved = indexed(snapshot.vehicles);
    const comparable = ["brand", "model", "year", "color", "gear", "mileage", "parkingLocation"];
    if (snapshot.total !== rows.length || !exactStock(stock, saved) || [...stock].some(([plate, row]) =>
      comparable.some(field => (field === "mileage" ? text(row[field]).replace(/,/g, "") : text(row[field])) !== text(saved.get(plate)?.[field])))) {
      throw new CatalogSourceFailure("snapshot-version-mismatch");
    }
  }
  const reportActive = row => {
    const status = text(row.status).toLowerCase();
    if (!status) throw new CatalogSourceFailure("report-status-missing");
    return !cancelled.has(status);
  };
  if (!line?.byPlate || Array.isArray(line.byPlate) || typeof line.byPlate !== "object") {
    throw new CatalogSourceFailure("source-unavailable:line");
  }
  const reservations = reservationsFrom([
    ["crm-sales", sales, reportActive], ["line", Object.values(line.byPlate), row => {
      if (typeof row.active !== "boolean") throw new CatalogSourceFailure("invalid-booking:line");
      return row.active;
    }],
    ["crm-bookings", booking, reportActive],
    ["booking-delivery", delivery?.records, row => reportActive({ status: row.workflowStatus || row.status }) || Boolean(row.deliveredAt)],
    ["realtime-bookings", v2?.queue, row => {
      if (!["WAITING","MATCHED","BOOKED","DONE","CANCELLED"].includes(row.status)) throw new CatalogSourceFailure("invalid-booking:realtime");
      return row.status !== "CANCELLED";
    }]
  ]);
  const original = await readOriginal({ marker, stock, staging });
  if (!exactStock(stock, original)) throw new CatalogSourceFailure("rt-stock-mismatch");
  const reviewMap = new Map();
  for (const entry of reviews) {
    const plate = normalizePlate(entry.plate);
    if (!plate || reviewMap.has(plate)) throw new CatalogSourceFailure("invalid-reviewed-stock");
    reviewMap.set(plate, entry);
  }
  const vehicles = [...stock].map(([key, row]) => {
    const source = original.get(key);
    const review = reviewMap.get(key);
    const approved = review?.version === marker.version && review.pdiNote === String(source.pdiNote ?? "");
    if (readyStatus.test(text(row.status)) && !Object.hasOwn(source, "pdiNote")) throw new CatalogSourceFailure("pdi-column-missing");
    return {
      plate: row.plate, brand: row.brand, model: row.model, year: row.year, color: row.color, gear: row.gear,
      mileage: row.mileage, parkingLocation: row.parkingLocation, vehicleGroup: row.vehicleGroup,
      status: row.status, [rt]: source.price, pdiNote: source.pdiNote,
      ...(approved && review.conditionReview ? { conditionReview: review.conditionReview } : {}),
      ...(approved && review.yardApproved === true ? { saleApproved: true, yardApprovalExpiresAt: review.yardApprovalExpiresAt } : {})
    };
  });
  const current = await readMarker();
  const finalIntegrity = await readImportIntegrity();
  if (current?.version !== marker.version || finalIntegrity?.status !== "complete" ||
      finalIntegrity.startedAt !== integrity.startedAt || finalIntegrity.completedAt !== integrity.completedAt) {
    throw new CatalogSourceFailure("stock-version-changed");
  }
  // Preserve source time rather than using the job time to renew expired stock.
  const validated = { ...marker, vehicles, total: vehicles.length };
  const plan = summarizeServerCatalogPlan({ stock: validated, marker, identitySecret }, reservations, botID, catalog, now());
  if (saveSnapshot && snapshot?.version !== marker.version) await saveSnapshot(validated);
  return { ...plan, stockExpiresAt: new Date(Date.parse(marker.updatedAt) + 48 * 3600_000).toISOString() };
}

export function pauseCount(catalog, identitySecret) {
  return planCatalogPause(catalog, identitySecret).length;
}
