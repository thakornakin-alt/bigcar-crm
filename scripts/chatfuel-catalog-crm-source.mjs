import { createHash } from "node:crypto";
import * as XLSX from "xlsx";
import { planStockEligibility, reconcileReservations } from "./chatfuel-catalog-preview.mjs";
import { yardExpiry } from "./chatfuel-catalog-recommend.mjs";

const sheetsOrigin = "https://sheets.googleapis.com";
const cancelledReports = new Set(["deleted", "send_cancelled", "cancelled", "ยกเลิก"]);
const stockColumns = {
  plate: "Plate", brand: "Brand", model: "Model", year: "ปีจดทะเบียน", color: "Color",
  status: "Status", gear: "Gear", mileage: "Mileage", pdiNote: "PdiNote",
  parkingLocation: "ParkingLocation", importedAt: "ImportedAt", vehicleGroup: "VehicleGroup", trim: "Trim"
};
const rt = "ราคาเสนอขายRT";
const stockSender = "sirinada.p@tgh.co.th";
const storeFields = {
  "line-reservations.json": ["storeUpdatedAt", "byPlate"],
  "realtime-booking-v2.json": ["storeUpdatedAt", "queue"],
  "booking-delivery.json": ["records"],
  "stock-import-staging.json": ["latestConfirmedId", "items"]
};

function columnName(index) {
  let column = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    column = String.fromCharCode(65 + (n - 1) % 26) + column;
  }
  return column;
}

async function getJson(url, headers, fetchImpl) {
  try {
    const response = await fetchImpl(url, {
      method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error("read failed");
    return await response.json();
  } catch {
    throw new Error("An authorized CRM source could not be read");
  }
}

function tokenClaims(token) {
  if (typeof token !== "string") return {};
  const segments = token.split(".");
  if (segments.length !== 3) return {};
  try {
    return JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8")) ?? {};
  } catch {
    return {};
  }
}

function catalogReaderToken(token) {
  const claims = tokenClaims(token);
  return claims.role === "bigcar_catalog_reader" && /^[a-f0-9-]{36}$/i.test(claims.sub ?? "");
}

export function createCrmReaders({ spreadsheetID, sheetsToken, getSheetsToken, supabaseOrigin, supabaseKey,
  supabaseReadToken, getSupabaseToken, storeReader, fetchImpl = fetch }) {
  const store = storeReader ? null : new URL(supabaseOrigin);
  const publicKey = typeof supabaseKey === "string" &&
    (supabaseKey.startsWith("sb_publishable_") || tokenClaims(supabaseKey).role === "anon");
  if (!/^[A-Za-z0-9_-]+$/.test(spreadsheetID || "") ||
      (!sheetsToken && typeof getSheetsToken !== "function") ||
      (storeReader ? typeof storeReader !== "function" :
        store.protocol !== "https:" || store.origin !== supabaseOrigin || !publicKey ||
        (typeof getSupabaseToken !== "function" && !catalogReaderToken(supabaseReadToken)))) {
    throw new Error("Scoped Google Sheets and Supabase reader credentials are required");
  }
  return {
    async readColumns(sheet, fields, optional = []) {
      const base = `${sheetsOrigin}/v4/spreadsheets/${spreadsheetID}/values`;
      const token = getSheetsToken ? await getSheetsToken() : sheetsToken;
      if (typeof token !== "string" || !token) throw new Error("Missing Google Sheets credential");
      const headers = { Authorization: `Bearer ${token}` };
      const range = encodeURIComponent(`${sheet}!1:1`);
      const heading = (await getJson(`${base}/${range}`, headers, fetchImpl)).values?.[0];
      if (!Array.isArray(heading)) throw new Error("CRM sheet header is missing");
      const normalized = heading.map(value => String(value).trim().normalize("NFKC").toLowerCase());
      const selected = Object.entries(fields).filter(([key, label]) =>
        !optional.includes(key) || normalized.includes(label.toLowerCase())
      );
      const query = new URLSearchParams({ majorDimension: "COLUMNS", valueRenderOption: "FORMATTED_VALUE" });
      for (const [, label] of selected) {
        const key = label.toLowerCase();
        const index = normalized.indexOf(key);
        if (index < 0 || normalized.lastIndexOf(key) !== index) throw new Error("CRM sheet columns are missing or ambiguous");
        const col = columnName(index);
        query.append("ranges", `${sheet}!${col}2:${col}`);
      }
      const values = (await getJson(`${base}:batchGet?${query}`, headers, fetchImpl)).valueRanges;
      if (!Array.isArray(values) || values.length !== selected.length) throw new Error("CRM sheet response is incomplete");
      const columns = values.map(value => value.values?.[0] ?? []);
      if (columns.some(column => !Array.isArray(column))) throw new Error("CRM sheet response is invalid");
      return Array.from({ length: Math.max(0, ...columns.map(column => column.length)) }, (_, index) =>
        Object.fromEntries(selected.map(([key], column) => [key, columns[column][index] ?? ""]))
      ).filter(row => Object.values(row).some(Boolean));
    },
    async readStore(key) {
      if (!Object.hasOwn(storeFields, key)) throw new Error("CRM store key is outside the reader scope");
      const fields = storeFields[key];
      let data;
      if (storeReader) {
        data = await storeReader(key);
      } else {
        const token = getSupabaseToken ? await getSupabaseToken() : supabaseReadToken;
        if (!catalogReaderToken(token)) throw new Error("Unexpected Supabase credential");
        const query = new URLSearchParams({ requested_key: key });
        data = await getJson(`${store.origin}/rest/v1/rpc/catalog_read_store?${query}`, {
          apikey: supabaseKey, Authorization: `Bearer ${token}`
        }, fetchImpl);
      }
      if (!data || Array.isArray(data) || fields.some(field => data[field] == null) ||
          Object.keys(data).some(field => !fields.includes(field))) {
        throw new Error("Required CRM store is missing");
      }
      return data;
    }
  };
}

function requirePlates(rows, isBlocking) {
  if (!Array.isArray(rows)) throw new Error("CRM status data is incomplete");
  return rows.filter(isBlocking).map(row => {
    if (typeof row.plate !== "string" || !row.plate.trim()) throw new Error("A blocking CRM row has no plate");
    return row.plate;
  });
}

function reportPlates(rows) {
  return requirePlates(rows, row => {
    if (!String(row?.status ?? "").trim()) throw new Error("A CRM report has no status");
    return !cancelledReports.has(String(row.status).trim().toLowerCase());
  });
}

function stockImportTime(value) {
  const text = String(value ?? "").trim();
  const local = text.match(/^(\d{4}-\d{2}-\d{2}) (\d{1,2}):(\d{2}:\d{2})$/);
  if (local) return Date.parse(`${local[1]}T${local[2].padStart(2, "0")}:${local[3]}+07:00`);
  return /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(text) ? Date.parse(text) : NaN;
}

function plateKey(value) {
  return String(value ?? "").trim().normalize("NFKC").toUpperCase()
    .replace(/\s*(?:กทม\.?|กรุงเทพ(?:มหานคร)?)\s*$/i, "").replace(/[.\-_/\\\s]+/g, "");
}

export function readRtColumn(bytes) {
  const workbook = XLSX.read(bytes, { type: "buffer" });
  const candidates = [];
  const label = value => String(value ?? "").trim().normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  for (const sheet of workbook.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheet], { header: 1, defval: "" });
    for (let header = 0; header < Math.min(12, rows.length); header++) {
      const headers = rows[header].map(label);
      const plate = headers.findIndex(value => ["ทะเบียน", "ทะเบียนรถ", "plate"].includes(value));
      const price = headers.indexOf(label(rt));
      if (plate < 0 || price < 0) continue;
      if (headers.lastIndexOf(label(rt)) !== price) throw new Error("Duplicate RT columns");
      const map = new Map();
      for (const row of rows.slice(header + 1)) {
        const key = plateKey(row[plate]);
        if (!key) continue;
        if (map.has(key)) throw new Error("Duplicate plates in the RT workbook");
        map.set(key, row[price]);
      }
      if (map.size) candidates.push(map);
      break;
    }
  }
  if (candidates.length !== 1) throw new Error("An unambiguous RT workbook tab is required");
  return candidates[0];
}

export function createOriginalRtReader({ readStore, gmailToken, getGmailToken, fetchImpl = fetch }) {
  return async ({ importedAt }) => {
    if (!gmailToken && !getGmailToken) throw new Error("A Gmail read-only token is required for the original RT workbook");
    const staging = await readStore("stock-import-staging.json");
    const item = staging?.items?.find(entry => entry.id === staging.latestConfirmedId);
    const confirmed = Date.parse(item?.confirmedAt);
    const received = Date.parse(item?.emailTime);
    if (item?.status !== "Confirmed" || item.source !== "gmail" ||
        !/^[0-9a-f]{64}$/.test(item.checksum || "") || !Number.isFinite(received) ||
        !Number.isFinite(confirmed) || Math.abs(confirmed - Date.parse(importedAt)) > 120_000) {
      throw new Error("The Gmail staging record does not match the stock import");
    }
    const base = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
    const token = getGmailToken ? await getGmailToken() : gmailToken;
    if (typeof token !== "string" || !token) throw new Error("Missing Gmail read-only credential");
    const headers = { Authorization: `Bearer ${token}` };
    const epoch = Math.floor(received / 1000);
    const params = new URLSearchParams({
      q: `from:${stockSender} after:${epoch - 2} before:${epoch + 2} has:attachment`,
      maxResults: "25"
    });
    const search = await getJson(`${base}?${params}`, headers, fetchImpl);
    if (search.nextPageToken) throw new Error("The confirmed stock email could not be uniquely located");
    for (const message of search.messages ?? []) {
      const url = `${base}/${encodeURIComponent(message.id)}`;
      const data = await getJson(`${url}?format=full`, headers, fetchImpl);
      if (Number(data.internalDate) !== received) continue;
      const parts = [data.payload];
      while (parts.length) {
        const part = parts.pop();
        parts.push(...(part?.parts ?? []));
        if (part?.filename !== item.fileName) continue;
        const body = part.body ?? {};
        const attachment = body.attachmentId
          ? await getJson(`${url}/attachments/${encodeURIComponent(body.attachmentId)}`, headers, fetchImpl)
          : body;
        if (!attachment.data) continue;
        const bytes = Buffer.from(attachment.data, "base64url");
        if (createHash("sha256").update(bytes).digest("hex") === item.checksum) return readRtColumn(bytes);
      }
    }
    throw new Error("The confirmed stock attachment could not be verified");
  };
}

// The caller supplies the confirmed channel list and approved read-only transports.
// Intentionally has no environment-loading or scheduled entry point.
export async function readCrmCatalogInput({ readColumns, readStore, readOriginalRt, extraFeeds, reviews = [], coverage }, clock = Date.now) {
  if (!Array.isArray(extraFeeds) || extraFeeds.some(feed => !/^[a-z][a-z0-9-]*$/.test(feed?.name) ||
      typeof feed.read !== "function")) throw new Error("Confirm the additional booking and sales feeds first");
  if (!Array.isArray(reviews) || reviews.some(review => !plateKey(review?.plate) ||
      typeof review.pdiNote !== "string" || (review.yardApproved != null && typeof review.yardApproved !== "boolean") ||
      (review.yardApproved === true && !Number.isFinite(yardExpiry(review.yardApprovalExpiresAt))))) {
    throw new Error("Invalid reviewed stock decisions");
  }
  const byPlate = new Map(reviews.map(review => [plateKey(review.plate), review]));
  if (byPlate.size !== reviews.length) throw new Error("Duplicate reviewed stock decisions");
  const [inventory, bookings, sales, line, realtime, delivery, additional] = await Promise.all([
    readColumns("StockInventory", { ...stockColumns, [rt]: rt }, [rt, "vehicleGroup", "trim"]),
    readColumns("BookingReports", { plate: "Plate", status: "Status" }),
    readColumns("SalesReports", { plate: "Plate", status: "Status" }),
    readStore("line-reservations.json"),
    readStore("realtime-booking-v2.json"),
    readStore("booking-delivery.json"),
    Promise.all(extraFeeds.map(async feed => ({ name: feed.name, blockedPlates: await feed.read() })))
  ]);
  if (!inventory.length || inventory.some(row => !String(row.plate ?? "").trim())) {
    throw new Error("Stock Inventory is empty or incomplete");
  }
  const imported = new Set(inventory.map(row => stockImportTime(row.importedAt)));
  const [importedAt] = imported;
  if (imported.size !== 1 || !Number.isFinite(importedAt)) throw new Error("Stock does not have one confirmed import timestamp");
  const current = clock();
  if (importedAt > current || current - importedAt > 48 * 3600_000) {
    throw new Error("Confirmed stock is stale or future-dated");
  }
  for (const [name, source] of [["LINE", line], ["Realtime V2", realtime]]) {
    const modified = Date.parse(source?.storeUpdatedAt);
    if (!Number.isFinite(modified) || modified > current) {
      throw new Error(`${name} reservation store timestamp is invalid`);
    }
  }
  const updatedAt = new Date(importedAt).toISOString();
  const prices = inventory.some(row => !Object.hasOwn(row, rt)) && readOriginalRt
    ? await readOriginalRt({ importedAt: updatedAt })
    : null;
  if (prices && !(prices instanceof Map)) throw new Error("The original RT source must return prices by stock plate");
  const vehicles = inventory.map(({ importedAt: _, ...row }) => {
    const key = plateKey(row.plate);
    const price = Object.hasOwn(row, rt) ? row[rt] : prices?.get(key);
    if (price === undefined) throw new Error("An explicit RT price source is required");
    const decision = byPlate.get(key);
    const currentReview = decision?.pdiNote === String(row.pdiNote ?? "") && decision.importedAt === updatedAt
      ? decision : null;
    return {
      ...row, [rt]: price,
      ...(currentReview?.conditionReview ? { conditionReview: currentReview.conditionReview } : {}),
      ...(currentReview?.yardApproved === true && row.status === "รอขาย-ลาน"
        ? { saleApproved: true, yardApprovalExpiresAt: currentReview.yardApprovalExpiresAt } : {})
    };
  });
  if (!line?.byPlate || typeof line.byPlate !== "object" || Array.isArray(line.byPlate)) {
    throw new Error("LINE reservation store is incomplete");
  }
  const linePlates = requirePlates(Object.values(line.byPlate).map(row => {
    if (typeof row?.active !== "boolean") throw new Error("LINE reservation status is missing");
    return { plate: row.plateNormalized, active: row.active };
  }), row => row.active);
  const realtimePlates = requirePlates(realtime?.queue, row => {
    if (!["WAITING", "MATCHED", "BOOKED", "DONE", "CANCELLED"].includes(row?.status)) {
      throw new Error("Realtime booking status is unknown");
    }
    return row.status !== "CANCELLED";
  });
  const deliveryPlates = requirePlates(delivery?.records, row => {
    const status = row?.workflowStatus || row?.status;
    if (!status) throw new Error("Booking delivery status is missing");
    return status !== "ยกเลิก" || Boolean(row.deliveredAt);
  });
  const coverageEvidence = typeof coverage === "function" ? await coverage() : coverage;
  const now = clock();
  const sources = [
    { name: "line", blockedPlates: linePlates },
    { name: "crm-bookings", blockedPlates: [...reportPlates(bookings), ...deliveryPlates] },
    { name: "realtime-bookings", blockedPlates: realtimePlates },
    { name: "crm-sales", blockedPlates: reportPlates(sales) },
    ...additional
  ].map(source => ({ ...source, capturedAt: new Date(now).toISOString(), complete: true }));
  const expectedSources = additional.map(source => source.name);
  const version = createHash("sha256").update(JSON.stringify({ updatedAt, vehicles })).digest("hex");
  const marker = { version, updatedAt };
  const stock = { ...marker, total: vehicles.length, vehicles };
  planStockEligibility(stock, marker, reconcileReservations(sources, expectedSources, now, coverageEvidence), now);
  return { stock, marker, sources, expectedSources, coverage: coverageEvidence };
}
