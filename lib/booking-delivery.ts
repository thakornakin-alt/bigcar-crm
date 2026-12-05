import { listReportHistory, lookupStockByPlate } from "@/lib/apps-script";
import { buildBookingDeliveryAlertSummary } from "@/lib/booking-delivery-alert";
import {
  bookingFoundationFromReport,
  mergeBookingFoundation,
  preserveCreatedAt,
  resolveBookingLifecycleTimestamps
} from "@/lib/booking-delivery-foundation";
import { mergeStockExtraFields } from "@/lib/stock-extra-fields";
import { getLastJsonStoreTiming, readJsonStore, readJsonStoreSnapshot, writeJsonStore } from "@/lib/json-store";
import type { BookingDeliveryRecord, BookingDeliveryStatus, BookingReport, ReportHistoryItem } from "@/lib/types";
import type { BookingDeliveryActor } from "@/lib/rdd-workspace-adapter";
import { attachOwnerToNewRecord, incrementRecordVersion, normalizeWorkspaceRecord } from "@/lib/rdd-workspace-adapter";
import { applyCanonicalCommissionCapture, type CanonicalSalespersonCapture, type CommissionGroupCapture } from "@/lib/commission-canonical-capture";
import { applyQaSyntheticCreateMetadata, type QaSyntheticCreateMetadata } from "@/lib/qa-synthetic-create";

type BookingDeliveryStore = {
  records: BookingDeliveryRecord[];
};

type BookingDeliveryTiming = {
  provider: string;
  readMs: number;
  normalizeMs: number;
  count: number;
};

const storeFile = "booking-delivery.json";
let lastBookingDeliveryTiming: BookingDeliveryTiming = {
  provider: String(process.env.BIG_CAR_STORE_PROVIDER || "json").trim().toLowerCase(),
  readMs: 0,
  normalizeMs: 0,
  count: 0
};

function blankStore(): BookingDeliveryStore {
  return { records: [] };
}

function text(value: unknown) {
  return String(value ?? "").trim();
}

function boolValue(value: unknown) {
  if (typeof value === "boolean") return value;
  const normalized = text(value).toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "y";
}

function stringArrayValue(value: unknown) {
  return Array.isArray(value) ? value.map((item) => text(item)).filter(Boolean) : [];
}

function normalizePlate(value: unknown) {
  return String(value || "").replace(/\s+/g, "").toUpperCase();
}

function normalizeWorkflowStatus(status: unknown, workflowStatus: unknown = ""): BookingDeliveryStatus | "" {
  const workflow = text(workflowStatus);
  if (workflow === "ยอดจอง" || workflow === "รอผลไฟแนนซ์" || workflow === "รอส่งมอบ" || workflow === "ยอดส่งมอบ" || workflow === "ยกเลิก") {
    return workflow;
  }
  const legacy = text(status);
  if (legacy === "รอผลไฟแนนซ์" || legacy === "รอส่งมอบ" || legacy === "ยอดส่งมอบ" || legacy === "ยกเลิก") return legacy;
  return "";
}

function normalizeLifecycleStatus(status: unknown) {
  return text(status) === "ยกเลิก" ? "ยกเลิก" : "ยอดจอง";
}

function getDisplayStatus(record?: Partial<BookingDeliveryRecord> | null) {
  if (!record) return "";
  if (text(record.status) === "ยกเลิก") return "ยกเลิก";
  return normalizeWorkflowStatus(record.status, record.workflowStatus) || "ยอดจอง";
}

export function getLastBookingDeliveryTiming() {
  return { ...lastBookingDeliveryTiming };
}

export type BookingDeliveryMutationIdentity = Pick<BookingDeliveryRecord, "id" | "bookingReportId" | "bookingId" | "salesReportId">;

export function findBookingDeliveryMutationIndex(records: BookingDeliveryRecord[], input: BookingDeliveryMutationIdentity) {
  const identities: Array<[keyof BookingDeliveryMutationIdentity, string]> = [
    ["id", text(input.id)],
    ["bookingReportId", text(input.bookingReportId)],
    ["bookingId", text(input.bookingId)],
    ["salesReportId", text(input.salesReportId)]
  ];
  const resolvedIndexes = new Set<number>();
  for (const [key, value] of identities) {
    if (!value) continue;
    const matches = records.reduce<number[]>((indexes, record, index) => {
      if (text(record[key]) === value) indexes.push(index);
      return indexes;
    }, []);
    if (matches.length > 1) throw new Error(`พบ transaction identity ซ้ำ: ${String(key)}`);
    if (matches.length === 1) resolvedIndexes.add(matches[0]);
  }
  if (resolvedIndexes.size > 1) throw new Error("transaction identity ไม่ตรงกัน");
  return resolvedIndexes.size === 1 ? [...resolvedIndexes][0] : -1;
}

export async function upsertBookingDeliveryRecordByTransaction(input: BookingDeliveryRecord) {
  const store = await readStore();
  if (!normalizePlate(input.plate)) throw new Error("ไม่พบทะเบียนสำหรับบันทึก Booking Delivery");
  const index = findBookingDeliveryMutationIndex(store.records, input);

  const existing = index >= 0 ? store.records[index] : null;
  const next: BookingDeliveryRecord = {
    ...existing,
    ...input,
    ...mergeBookingFoundation(input, existing),
    garageOutDate: text(input.garageOutDate || existing?.garageOutDate),
    garageReturnDate: text(input.garageReturnDate || existing?.garageReturnDate),
    spaFullSystemDone: typeof input.spaFullSystemDone === "boolean" ? input.spaFullSystemDone : boolValue(existing?.spaFullSystemDone),
    oilChangeDone: typeof input.oilChangeDone === "boolean" ? input.oilChangeDone : boolValue(existing?.oilChangeDone),
    decalRemovalDone: typeof input.decalRemovalDone === "boolean" ? input.decalRemovalDone : boolValue(existing?.decalRemovalDone),
    insuranceDone: typeof input.insuranceDone === "boolean" ? input.insuranceDone : boolValue(existing?.insuranceDone),
    id: existing?.id || input.id,
    bookingId: existing?.bookingId || input.bookingId,
    bookingReportId: existing?.bookingReportId || input.bookingReportId,
    salesReportId: existing?.salesReportId || input.salesReportId,
    statusSource: input.statusSource || existing?.statusSource || "auto",
    workflowStatus: normalizeWorkflowStatus(input.status || existing?.status, (input as BookingDeliveryRecord).workflowStatus || existing?.workflowStatus),
    financeCaseSubmitted: typeof input.financeCaseSubmitted === "boolean" ? input.financeCaseSubmitted : boolValue(existing?.financeCaseSubmitted),
    financeCaseSubmittedAt: text(input.financeCaseSubmittedAt || existing?.financeCaseSubmittedAt),
    financeCaseNote: text(input.financeCaseNote || existing?.financeCaseNote),
    financeAttachmentIds: Array.isArray(input.financeAttachmentIds) ? input.financeAttachmentIds.map((item) => text(item)).filter(Boolean) : stringArrayValue(existing?.financeAttachmentIds),
    createdAt: preserveCreatedAt(input.createdAt, existing?.createdAt) || new Date().toISOString(),
    updatedAt: input.updatedAt || new Date().toISOString()
  };

  if (index >= 0) {
    store.records[index] = next;
  } else {
    store.records.unshift(next);
  }

  await writeStore(store);
  return next;
}

function moneyText(value: unknown) {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return "";
  const numeric = Number(raw.replace(/[^\d.-]/g, ""));
  if (!Number.isFinite(numeric)) return text(value);
  return new Intl.NumberFormat("th-TH", { maximumFractionDigits: 0 }).format(numeric);
}

function extractLineValue(textValue: string, labels: string[]) {
  const lines = String(textValue || "").split(/\r?\n/);
  for (const line of lines) {
    const compact = line.replace(/\*/g, "").trim();
    for (const label of labels) {
      if (compact.startsWith(label)) {
        return compact.slice(label.length).replace(/^[:：\s-]+/, "").trim();
      }
    }
  }
  return "";
}

function normalizeTeamId(value: string) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9ก-๙_-]/g, "");
}

function deriveStatus(report: ReportHistoryItem | null, sales: ReportHistoryItem | null, current?: BookingDeliveryRecord): BookingDeliveryStatus {
  if (current?.statusSource === "manual" && text(current.status) === "ยกเลิก") return "ยกเลิก";
  if (report?.status === "send_cancelled" || report?.status === "deleted") return "ยกเลิก";
  return normalizeLifecycleStatus(current?.status);
}

function deriveWorkflowStatus(report: ReportHistoryItem | null, sales: ReportHistoryItem | null, current?: BookingDeliveryRecord): BookingDeliveryStatus | "" {
  if (text(current?.status) === "ยกเลิก") return "ยกเลิก";
  const payment = extractLineValue(String(report?.reportText || sales?.reportText || ""), ["การชำระเงิน"]);
  const source = `${payment} ${report?.reportText || sales?.reportText || ""}`.toLowerCase();
  if (sales?.status === "closed" || sales?.status === "delivered") return "ยอดส่งมอบ";
  if (source.includes("finance") || source.includes("ไฟแนนซ์")) return "รอผลไฟแนนซ์";
  if (source.includes("cash") || source.includes("สด")) return "รอส่งมอบ";
  if (sales) return "รอส่งมอบ";
  return normalizeWorkflowStatus(current?.status, current?.workflowStatus);
}

function deriveSummary(
  status: BookingDeliveryStatus,
  report?: ReportHistoryItem | null,
  sales?: ReportHistoryItem | null,
  current?: BookingDeliveryRecord | null
) {
  const plate = text(report?.plate || sales?.plate || current?.plate);
  const customer = text(report?.customerName || sales?.customerName || current?.customerName);
  const model = [
    text(report?.brand || sales?.brand || current?.brand),
    text(report?.model || sales?.model || current?.model),
    text(report?.year || sales?.year || current?.year)
  ]
    .filter(Boolean)
    .join(" ");
  const parts = [plate, customer, model].filter(Boolean);
  return `${status}${parts.length ? ` · ${parts.join(" / ")}` : ""}`;
}

function deriveAlertSummary(
  status: BookingDeliveryStatus | "",
  report?: ReportHistoryItem | null,
  sales?: ReportHistoryItem | null,
  current?: BookingDeliveryRecord | null
) {
  if (status === "ยกเลิก") return "รายการถูกยกเลิก";
  if (status === "ยอดส่งมอบ") return "ยอดส่งมอบครบแล้ว";
  if (status === "รอผลไฟแนนซ์") {
    const finance = text(current?.financeCaseNote || "");
    return finance ? `รอผลไฟแนนซ์ · ${finance}` : "รอผลไฟแนนซ์";
  }
  if (current) return buildBookingDeliveryAlertSummary({ ...current, status: status || "ยอดจอง" });
  const payment = extractLineValue(String(report?.reportText || ""), ["การชำระเงิน"]);
  if (payment.toLowerCase().includes("finance") || payment.includes("ไฟแนนซ์")) return "รอผลไฟแนนซ์";
  if (sales) return "มีรายงานขายแล้ว";
  return "ยอดจอง";
}

async function readStore(): Promise<BookingDeliveryStore> {
  const start = Date.now();
  const parsed = await readJsonStore<Partial<BookingDeliveryStore>>(storeFile, blankStore());
  const readTiming = getLastJsonStoreTiming();
  const normalizeStart = Date.now();
  const records = Array.isArray(parsed.records) ? parsed.records : [];
  const normalized = {
    records: records.map((record) => normalizeWorkspaceRecord({
      ...record,
      bookingDate: text((record as BookingDeliveryRecord).bookingDate) || undefined,
      deliveredAt: text((record as BookingDeliveryRecord).deliveredAt) || undefined,
      cancelledAt: text((record as BookingDeliveryRecord).cancelledAt) || undefined,
      isCounted: typeof (record as BookingDeliveryRecord).isCounted === "boolean"
        ? (record as BookingDeliveryRecord).isCounted
        : undefined,
      status: normalizeLifecycleStatus(record.status),
      workflowStatus: normalizeWorkflowStatus(record.status, (record as BookingDeliveryRecord).workflowStatus),
      garageOutDate: text((record as BookingDeliveryRecord).garageOutDate || ""),
      garageReturnDate: text((record as BookingDeliveryRecord).garageReturnDate || ""),
      spaFullSystemDone: boolValue((record as BookingDeliveryRecord).spaFullSystemDone),
      oilChangeDone: boolValue((record as BookingDeliveryRecord).oilChangeDone),
      decalRemovalDone: boolValue((record as BookingDeliveryRecord).decalRemovalDone),
      insuranceDone: boolValue((record as BookingDeliveryRecord).insuranceDone),
      financeCaseSubmitted: boolValue((record as BookingDeliveryRecord).financeCaseSubmitted),
      financeCaseSubmittedAt: text((record as BookingDeliveryRecord).financeCaseSubmittedAt || ""),
      financeCaseNote: text((record as BookingDeliveryRecord).financeCaseNote || ""),
      financeAttachmentIds: stringArrayValue((record as BookingDeliveryRecord).financeAttachmentIds)
    } as BookingDeliveryRecord))
  };
  console.info("[booking-delivery-timing] normalize records", {
    ms: Date.now() - normalizeStart,
    count: normalized.records.length
  });
  lastBookingDeliveryTiming = {
    provider: readTiming.provider,
    readMs: readTiming.readMs,
    normalizeMs: Date.now() - normalizeStart,
    count: normalized.records.length
  };
  return normalized;
}

export async function listBookingDeliveryRecordsWithRevision() {
  const snapshot = await readJsonStoreSnapshot<Partial<BookingDeliveryStore>>(storeFile, blankStore());
  const records = Array.isArray(snapshot.data.records) ? snapshot.data.records : [];
  return {
    records: records.map((record) => normalizeWorkspaceRecord({
      ...record,
      bookingDate: text((record as BookingDeliveryRecord).bookingDate) || undefined,
      deliveredAt: text((record as BookingDeliveryRecord).deliveredAt) || undefined,
      cancelledAt: text((record as BookingDeliveryRecord).cancelledAt) || undefined,
      isCounted: typeof (record as BookingDeliveryRecord).isCounted === "boolean" ? (record as BookingDeliveryRecord).isCounted : undefined,
      status: normalizeLifecycleStatus(record.status),
      workflowStatus: normalizeWorkflowStatus(record.status, (record as BookingDeliveryRecord).workflowStatus),
      garageOutDate: text((record as BookingDeliveryRecord).garageOutDate || ""),
      garageReturnDate: text((record as BookingDeliveryRecord).garageReturnDate || ""),
      spaFullSystemDone: boolValue((record as BookingDeliveryRecord).spaFullSystemDone),
      oilChangeDone: boolValue((record as BookingDeliveryRecord).oilChangeDone),
      decalRemovalDone: boolValue((record as BookingDeliveryRecord).decalRemovalDone),
      insuranceDone: boolValue((record as BookingDeliveryRecord).insuranceDone),
      financeCaseSubmitted: boolValue((record as BookingDeliveryRecord).financeCaseSubmitted),
      financeCaseSubmittedAt: text((record as BookingDeliveryRecord).financeCaseSubmittedAt || ""),
      financeCaseNote: text((record as BookingDeliveryRecord).financeCaseNote || ""),
      financeAttachmentIds: stringArrayValue((record as BookingDeliveryRecord).financeAttachmentIds)
    } as BookingDeliveryRecord)),
    revision: snapshot.revision
  };
}

async function writeStore(store: BookingDeliveryStore) {
  await writeJsonStore(storeFile, store);
}

function nextBookingId(records: BookingDeliveryRecord[], createdAt: string) {
  const stamp = (createdAt || new Date().toISOString()).slice(0, 7).replace("-", "");
  const prefix = `BK-${stamp}-`;
  const maxSequence = records
    .map((record) => {
      const match = String(record.bookingId || "").match(new RegExp(`^${prefix}(\\d{4})$`));
      return match ? Number(match[1]) : 0;
    })
    .reduce((max, value) => Math.max(max, value), 0);
  return `${prefix}${String(maxSequence + 1).padStart(4, "0")}`;
}

function stockPick(source: Record<string, unknown>, keys: string[]) {
  const extra = source.extraFields && typeof source.extraFields === "object" ? (source.extraFields as Record<string, unknown>) : {};
  for (const key of keys) {
    const value = source[key] ?? extra[key];
    if (value !== undefined && value !== null && text(value)) return text(value);
  }
  return "";
}

async function resolveStockSnapshot(plate: string) {
  const normalized = normalizePlate(plate);
  if (!normalized) return null;
  const stock = await lookupStockByPlate(plate).catch(() => null);
  if (!stock) return null;
  const [merged] = await mergeStockExtraFields([stock]);
  const raw = (merged || stock) as Record<string, unknown>;
  return {
    engineNo: stockPick(raw, ["engineNo", "engineNumber", "engine", "เลขเครื่อง", "เลขเครื่องยนต์", "MotorNo", "Motor No"]),
    chassisNo: stockPick(raw, ["vin", "chassisNo", "chassisNumber", "เลขตัวถัง", "เลขตัวรถ", "VIN", "Chassis"]),
    deliveryLocation: stockPick(raw, ["parkingLocation", "ParkingLocation", "location", "สถานที่จอด", "สถานที่ส่งมอบ"]),
    source: stockPick(raw, ["source", "แหล่งที่มา"]),
    ownership: stockPick(raw, ["ownership", "กรรมสิทธิ์"]),
    project: stockPick(raw, ["project", "PROJECT"]),
    campaign: stockPick(raw, ["campaign", "CAMPAIGN"]),
    salePrice: stockPick(raw, ["salePrice", "price", "ราคาเสนอขายRT", "ราคาตั้งขาย"]),
    model: stockPick(raw, ["model", "รุ่นรถยนต์", "รุ่น"]),
    brand: stockPick(raw, ["brand", "ยี่ห้อ", "ยี่ห้อรถ"]),
    year: stockPick(raw, ["year", "ปีจด", "ปีรถ"]),
    color: stockPick(raw, ["color", "สี"])
  };
}

export async function syncBookingDeliveryFromReportHistory() {
  const startedAt = performance.now();
  let reportHistoryMs = 0;
  let reportCount = 0;
  try {
    const historyStartedAt = performance.now();
    let reports;
    try {
      reports = await listReportHistory("", "all", { includeExcluded: true });
    } finally {
      reportHistoryMs = Math.round(performance.now() - historyStartedAt);
    }
    reportCount = reports.length;
    return await upsertBookingDeliveryFromReportHistory(reports);
  } finally {
    // Aggregate performance diagnostics only: no customer, plate, or report identifiers.
    console.info("[booking-delivery-history-sync-timing]", {
      totalMs: Math.round(performance.now() - startedAt),
      reportHistoryMs,
      reportCount
    });
  }
}

/**
 * A sales save changes only its linked booking's delivery projection.
 * Keep the exact one-to-one relationship check and fall back to the original
 * full sync when the history is incomplete or ambiguous.
 */
export async function syncBookingDeliveryForSalesReport(bookingReportId: string, salesReportId: string) {
  const linkedBookingId = text(bookingReportId);
  const linkedSalesId = text(salesReportId);
  if (!linkedBookingId || !linkedSalesId) {
    // A sales save without an exact relationship must not rewrite unrelated bookings.
    console.info("[sales-delivery-targeted-sync]", { mode: "skipped_missing_identity" });
    return [];
  }

  const reports = await listReportHistory("", "all", { includeExcluded: true });
  const bookings = reports.filter((item) => item.type === "booking" && item.id === linkedBookingId && item.status !== "deleted");
  const linkedSales = reports.filter((item) =>
    item.type === "sales" && text(item.bookingReportId) === linkedBookingId && item.status !== "deleted"
  );
  if (bookings.length === 0 || linkedSales.length === 0) {
    // Aggregate diagnostics only; never emit report IDs, plates or customer details.
    const activeReports = reports.filter((item) => item.status !== "deleted");
    const bookingHistory = activeReports.filter((item) => item.type === "booking");
    const salesHistory = activeReports.filter((item) => item.type === "sales");
    const bookingIds = new Set(bookingHistory.map((item) => text(item.id)));
    console.info("[sales-delivery-link-diagnostics]", {
      historyCount: reports.length,
      activeBookingCount: bookingHistory.length,
      activeSalesCount: salesHistory.length,
      salesWithBookingIdCount: salesHistory.filter((item) => Boolean(text(item.bookingReportId))).length,
      salesWithKnownBookingIdCount: salesHistory.filter((item) => bookingIds.has(text(item.bookingReportId))).length,
      savedBookingIdPresentInHistory: bookingIds.has(linkedBookingId),
      savedSaleIdPresentInHistory: salesHistory.some((item) => text(item.id) === linkedSalesId),
      linkedSalesCount: linkedSales.length
    });
    // The report-history feed can lag a newly saved report. Do not run a costly
    // full-history stock refresh or infer a booking from a plate/customer name.
    console.info("[sales-delivery-targeted-sync]", {
      mode: "skipped_unmatched",
      bookingMatches: bookings.length,
      salesMatches: linkedSales.length
    });
    return [];
  }
  if (bookings.length !== 1 || linkedSales.length !== 1 || linkedSales[0].id !== linkedSalesId) {
    console.info("[sales-delivery-targeted-sync]", { mode: "full_fallback_ambiguous", bookingMatches: bookings.length, salesMatches: linkedSales.length });
    return upsertBookingDeliveryFromReportHistory(reports);
  }
  console.info("[sales-delivery-targeted-sync]", { mode: "targeted", bookingMatches: 1, salesMatches: 1 });
  return upsertBookingDeliveryFromReportHistory([bookings[0], linkedSales[0]]);
}

export async function upsertBookingDeliveryFromBookingReport(
  report: BookingReport,
  actor?: BookingDeliveryActor | null,
  commissionCapture?: {
    salesperson?: CanonicalSalespersonCapture;
    group?: CommissionGroupCapture;
    qaSynthetic?: QaSyntheticCreateMetadata;
  }
) {
  // Independent reads can overlap; the transactional upsert still re-reads before writing.
  const [existingStore, stockSnapshot] = await Promise.all([
    readStore(),
    resolveStockSnapshot(report.plate)
  ]);
  const reportHistoryItem: ReportHistoryItem = {
    id: report.id,
    type: "booking",
    bookingDate: text(report.bookingDate) || undefined,
    createdAt: report.createdAt || new Date().toISOString(),
    updatedAt: report.updatedAt || report.createdAt || new Date().toISOString(),
    status: report.status === "send_cancelled" ? "send_cancelled" : "draft",
    customerName: report.customerName,
    address: report.address,
    phone: report.phone,
    idCard: report.idCard,
    plate: report.plate,
    brand: report.brand,
    model: report.model,
    year: report.year,
    color: report.color,
    saleName: report.saleName,
    teamName: report.teamName,
    emailSubject: report.emailSubject,
    emailTo: report.emailTo,
    emailCc: report.emailCc,
    emailStatus: "saved",
    lineStatus: "saved",
    ocrStatus: "saved",
    emailDraftId: "",
    driveFolderUrl: "",
    attachments: report.attachments || [],
    reportText: report.reportText
  };

  const existingMatches = existingStore.records.filter((record) => record.bookingReportId === report.id);
  if (existingMatches.length > 1) throw new Error("พบ Booking Report relationship ซ้ำ");
  const existing = existingMatches[0] || null;
  let next = buildRecordFromReports(
    reportHistoryItem,
    null,
    existing || undefined,
    existing?.bookingId || nextBookingId(existingStore.records, report.createdAt || new Date().toISOString())
  );
  next = applyCanonicalCommissionCapture(next, {
    salesperson: commissionCapture?.salesperson,
    group: existing ? undefined : commissionCapture?.group
  }).record;
  if (!existing) next = applyQaSyntheticCreateMetadata(next, commissionCapture?.qaSynthetic);
  if (!existing) next = attachOwnerToNewRecord(next, actor);
  if (!existing) {
    const payment = text(report.paymentType || "");
    if (payment.toLowerCase().includes("finance") || payment.includes("ไฟแนนซ์")) {
      next.workflowStatus = "รอผลไฟแนนซ์";
    } else if (payment.toLowerCase().includes("cash") || payment.includes("สด")) {
      next.workflowStatus = "รอส่งมอบ";
    } else {
      next.workflowStatus = "";
    }
    next.status = "ยอดจอง";
    next.alertSummary = buildBookingDeliveryAlertSummary({ ...next, status: getDisplayStatus(next) || "ยอดจอง" });
  }
  if (stockSnapshot) {
    next.engineNo = next.engineNo || stockSnapshot.engineNo;
    next.chassisNo = next.chassisNo || stockSnapshot.chassisNo;
    next.deliveryLocation = next.deliveryLocation || stockSnapshot.deliveryLocation;
    next.source = next.source || stockSnapshot.source;
    next.ownership = next.ownership || stockSnapshot.ownership;
    next.project = next.project || stockSnapshot.project;
    next.campaign = next.campaign || stockSnapshot.campaign;
    next.salePrice = next.salePrice || stockSnapshot.salePrice;
    next.model = next.model || stockSnapshot.model;
    next.brand = next.brand || stockSnapshot.brand;
    next.year = next.year || stockSnapshot.year;
    next.color = next.color || stockSnapshot.color;
    next.summary = deriveSummary(getDisplayStatus(next) || "ยอดจอง", reportHistoryItem, null);
    next.alertSummary = deriveAlertSummary(getDisplayStatus(next), reportHistoryItem, null, next);
  }
  return upsertBookingDeliveryRecordByTransaction(next);
}

function buildRecordFromReports(
  booking: ReportHistoryItem,
  sales: ReportHistoryItem | null,
  current?: BookingDeliveryRecord,
  bookingId?: string
): BookingDeliveryRecord {
  const now = new Date().toISOString();
  const resolvedBookingId = current?.bookingId || bookingId || nextBookingId([...(current ? [current] : [])], booking.createdAt || now);
  const paymentText = extractLineValue(String(booking.reportText || sales?.reportText || ""), ["การชำระเงิน"]);
  const status = deriveStatus(booking, sales, current);
  const workflowStatus = deriveWorkflowStatus(booking, sales, current);
  const summary = deriveSummary(workflowStatus || status, booking, sales, current);
  const alertSummary = deriveAlertSummary(workflowStatus || status, booking, sales, current);
  const teamId = normalizeTeamId(text(booking.teamName || sales?.teamName || booking.saleName || sales?.saleName));
  return {
    id: current?.id || booking.id,
    bookingId: resolvedBookingId,
    ...bookingFoundationFromReport(booking.bookingDate, current),
    bookingReportId: booking.id,
    salesReportId: sales?.id || current?.salesReportId || "",
    qaTestRecord: sales?.qaTestRecord === true || current?.qaTestRecord === true ? true : undefined,
    excludeFromMetrics: sales?.excludeFromMetrics === true || current?.excludeFromMetrics === true ? true : undefined,
    isCounted: sales?.isCounted === false ? false : current?.isCounted,
    qaTestMarker: sales?.qaTestMarker || current?.qaTestMarker,
    plate: text(booking.plate || sales?.plate),
    customerName: text(booking.customerName || sales?.customerName),
    brand: text(booking.brand || sales?.brand),
    model: text(booking.model || sales?.model),
    year: text(booking.year || sales?.year),
    color: text(booking.color || sales?.color),
    engineNo: text(booking.engineNo || sales?.engineNo || current?.engineNo),
    chassisNo: text(booking.chassisNo || sales?.chassisNo || current?.chassisNo),
    saleName: text(booking.saleName || sales?.saleName),
    salespersonUserId: current?.salespersonUserId,
    salespersonDisplayName: current?.salespersonDisplayName,
    commissionGroup: current?.commissionGroup,
    commissionGroupSource: current?.commissionGroupSource,
    commissionGroupCapturedAt: current?.commissionGroupCapturedAt,
    archivedAt: text(current?.archivedAt) || undefined,
    archiveReason: text(current?.archiveReason) || undefined,
    teamName: text(booking.teamName || sales?.teamName),
    teamId,
    source: text(
      extractLineValue(String(booking.reportText || sales?.reportText || ""), ["แหล่งที่มา"]) || current?.source
    ),
    ownership: text(
      extractLineValue(String(booking.reportText || sales?.reportText || ""), ["กรรมสิทธิ์"]) || current?.ownership
    ),
    project: text(
      extractLineValue(String(booking.reportText || sales?.reportText || ""), ["Project", "project"]) || current?.project
    ),
    campaign: text(
      extractLineValue(String(booking.reportText || sales?.reportText || ""), ["Campaign", "campaign"]) || current?.campaign
    ),
    bookingPrice: moneyText(extractLineValue(String(booking.reportText || ""), ["จองรถยนต์"])),
    salePrice: moneyText(
      extractLineValue(String(sales?.reportText || booking.reportText || ""), ["ราคาที่ตั้งขาย", "ราคาตั้งขาย", "ราคาขาย"]) ||
        current?.salePrice
    ),
    finalPrice: moneyText(extractLineValue(String(sales?.reportText || booking.reportText || ""), ["ราคาที่ขาย"]) || current?.finalPrice),
    centralDiscount: moneyText(
      extractLineValue(String(sales?.reportText || booking.reportText || ""), ["ส่วนลดส่วนกลาง", "ส่วนลด"]) || current?.centralDiscount
    ),
    bookingDeduction: moneyText(
      extractLineValue(String(sales?.reportText || booking.reportText || ""), ["หักเงินจอง"]) ||
        extractLineValue(String(booking.reportText || ""), ["จองรถยนต์"]) ||
        current?.bookingDeduction
    ),
    downPayment: moneyText(extractLineValue(String(sales?.reportText || ""), ["เงินดาวน์"]) || current?.downPayment),
    netPayment: moneyText(extractLineValue(String(sales?.reportText || ""), ["จ่ายสุทธิ"]) || current?.netPayment),
    paymentType: text(extractLineValue(String(booking.reportText || sales?.reportText || ""), ["การชำระเงิน"]) || paymentText),
    deliveryDate: text(extractLineValue(String(sales?.reportText || ""), ["วันรับรถ"]) || current?.deliveryDate),
    deliveryLocation: text(extractLineValue(String(sales?.reportText || ""), ["สาขา"]) || current?.deliveryLocation),
    garageOutDate: text(current?.garageOutDate || ""),
    garageReturnDate: text(current?.garageReturnDate || ""),
    spaFullSystemDone: boolValue(current?.spaFullSystemDone),
    oilChangeDone: boolValue(current?.oilChangeDone),
    decalRemovalDone: boolValue(current?.decalRemovalDone),
    insuranceDone: boolValue(current?.insuranceDone),
    workflowStatus,
    financeCaseSubmitted: boolValue(current?.financeCaseSubmitted),
    financeCaseSubmittedAt: text(current?.financeCaseSubmittedAt || ""),
    financeCaseNote: text(current?.financeCaseNote || ""),
    financeAttachmentIds: stringArrayValue(current?.financeAttachmentIds),
    status,
    statusSource: current?.statusSource || "auto",
    summary,
    alertSummary,
    cancelReason: text(current?.cancelReason || ""),
    createdAt: current?.createdAt || booking.createdAt || now,
    updatedAt: now
  };
}

export async function listBookingDeliveryRecords() {
  return (await readStore()).records;
}

export async function getBookingDeliveryRecord(id: string) {
  const safeId = text(id);
  return (await readStore()).records.find((record) => record.id === safeId || record.bookingId === safeId) || null;
}

/** Capture only on the exact Booking Report relationship; never joins by owner/name/actor. */
export async function captureBookingDeliverySalespersonFromSalesReport(input: { bookingReportId: string; salesperson: CanonicalSalespersonCapture }) {
  const bookingReportId = text(input.bookingReportId);
  if (!bookingReportId) return null;
  const store = await readStore();
  const matches = store.records.filter((record) => record.bookingReportId === bookingReportId);
  if (matches.length !== 1) return null;
  const index = store.records.findIndex((record) => record.id === matches[0].id);
  const captured = applyCanonicalCommissionCapture(store.records[index], { salesperson: input.salesperson });
  if (!captured.changedFields.length) return { record: store.records[index], changedFields: [] as string[] };
  store.records[index] = { ...captured.record, updatedAt: new Date().toISOString() };
  await writeStore(store);
  return { record: store.records[index], changedFields: captured.changedFields };
}

export async function upsertBookingDeliveryFromReportHistory(reports: ReportHistoryItem[]) {
  const startedAt = performance.now();
  const storeReadStartedAt = performance.now();
  const store = await readStore();
  const storeReadMs = Math.round(performance.now() - storeReadStartedAt);
  let stockLookupMs = 0;
  let stockLookupCount = 0;
  const activeReports = reports.filter((report) => report.status !== "deleted");
  const bookings = activeReports.filter((report) => report.type === "booking");
  const sales = activeReports.filter((report) => report.type === "sales");
  const workingRecords = [...store.records];
  const salesByBookingReportId = new Map<string, ReportHistoryItem[]>();
  for (const sale of sales) {
    const bookingReportId = text(sale.bookingReportId);
    if (!bookingReportId) continue;
    salesByBookingReportId.set(bookingReportId, [...(salesByBookingReportId.get(bookingReportId) || []), sale]);
  }

  // Resolve stock snapshots in bounded parallel batches. Preserve the booking
  // mutation order and all existing field-merging/status logic below.
  // A low limit avoids overwhelming the Apps Script stock endpoint.
  const stockSnapshots = new Map<string, Awaited<ReturnType<typeof resolveStockSnapshot>>>();
  const stockPlateByKey = new Map<string, string>();
  for (const booking of bookings) {
    const key = normalizePlate(booking.plate);
    if (key && !stockPlateByKey.has(key)) stockPlateByKey.set(key, booking.plate);
  }
  const stockPlates = [...stockPlateByKey.entries()];
  const stockLookupStartedAt = performance.now();
  const stockConcurrency = 4;
  for (let offset = 0; offset < stockPlates.length; offset += stockConcurrency) {
    const batch = stockPlates.slice(offset, offset + stockConcurrency);
    const results = await Promise.all(batch.map(async ([key, plate]) => {
      return [key, await resolveStockSnapshot(plate)] as const;
    }));
    for (const [plate, snapshot] of results) stockSnapshots.set(plate, snapshot);
  }
  stockLookupMs = performance.now() - stockLookupStartedAt;
  stockLookupCount = stockPlates.length;

  for (const booking of bookings) {
    const exactSales = salesByBookingReportId.get(booking.id) || [];
    const salesReport = exactSales.length === 1 ? exactSales[0] : null;
    const existingMatches = workingRecords.filter((record) => record.bookingReportId === booking.id);
    if (existingMatches.length > 1) continue;
    const existing = existingMatches[0] || null;
    const next = buildRecordFromReports(
      booking,
      salesReport,
      existing || undefined,
      existing?.bookingId || nextBookingId(workingRecords, booking.createdAt || new Date().toISOString())
    );
    const stockSnapshot = stockSnapshots.get(normalizePlate(next.plate)) || null;
    if (stockSnapshot) {
      next.engineNo = next.engineNo || stockSnapshot.engineNo;
      next.chassisNo = next.chassisNo || stockSnapshot.chassisNo;
      next.deliveryLocation = next.deliveryLocation || stockSnapshot.deliveryLocation;
      next.source = next.source || stockSnapshot.source;
      next.ownership = next.ownership || stockSnapshot.ownership;
      next.project = next.project || stockSnapshot.project;
      next.campaign = next.campaign || stockSnapshot.campaign;
      next.salePrice = next.salePrice || stockSnapshot.salePrice;
      next.model = next.model || stockSnapshot.model;
      next.brand = next.brand || stockSnapshot.brand;
      next.year = next.year || stockSnapshot.year;
      next.color = next.color || stockSnapshot.color;
      next.summary = deriveSummary(getDisplayStatus(next) || "ยอดจอง", booking, salesReport);
      next.alertSummary = deriveAlertSummary(getDisplayStatus(next), booking, salesReport, next);
    }
    const index = workingRecords.findIndex((record) => record.id === next.id || record.bookingId === next.bookingId);
    if (index >= 0) workingRecords[index] = next;
    else workingRecords.push(next);
  }

  store.records = workingRecords;
  const storeWriteStartedAt = performance.now();
  await writeStore(store);
  const storeWriteMs = Math.round(performance.now() - storeWriteStartedAt);
  console.info("[booking-delivery-history-upsert-timing]", {
    totalMs: Math.round(performance.now() - startedAt),
    storeReadMs,
    bookingCount: bookings.length,
    stockLookupCount,
    stockLookupMs: Math.round(stockLookupMs),
    storeWriteMs
  });
  return store.records;
}

export async function updateBookingDeliveryRecord(input: {
  id: string;
  status?: BookingDeliveryStatus;
  workflowStatus?: BookingDeliveryStatus | "";
  bookingDate?: string;
  isCounted?: boolean;
  deliveryDate?: string;
  deliveryLocation?: string;
  garageOutDate?: string;
  garageReturnDate?: string;
  spaFullSystemDone?: boolean;
  oilChangeDone?: boolean;
  decalRemovalDone?: boolean;
  insuranceDone?: boolean;
  financeCaseSubmitted?: boolean;
  financeCaseSubmittedAt?: string;
  financeCaseNote?: string;
  financeAttachmentIds?: string[];
  alertSummary?: string;
  cancelReason?: string;
}) {
  const store = await readStore();
  const id = text(input.id);
  const index = store.records.findIndex((record) => record.id === id || record.bookingId === id);
  if (index < 0) throw new Error("ไม่พบ Booking Delivery");

  const current = store.records[index];
  const now = new Date().toISOString();
  const nextWorkflowStatus = normalizeWorkflowStatus(current.status, input.workflowStatus ?? current.workflowStatus);
  const nextStatus = input.status === "ยกเลิก" ? "ยกเลิก" : normalizeLifecycleStatus(current.status);
  const lifecycleTimestamps = resolveBookingLifecycleTimestamps({
    workflowStatus: nextWorkflowStatus,
    status: nextStatus,
    deliveryDate: input.deliveryDate ?? current.deliveryDate,
    deliveredAt: current.deliveredAt,
    cancelledAt: current.cancelledAt,
    now
  });
  const next: BookingDeliveryRecord = {
    ...current,
    ...lifecycleTimestamps,
    bookingDate: input.bookingDate === undefined ? current.bookingDate : text(input.bookingDate) || undefined,
    isCounted: typeof input.isCounted === "boolean"
      ? input.isCounted
      : typeof current.isCounted === "boolean"
        ? current.isCounted
        : true,
    status: nextStatus,
    statusSource: "manual",
    workflowStatus: nextStatus === "ยกเลิก" ? "ยกเลิก" : nextWorkflowStatus,
    deliveryDate: text(input.deliveryDate ?? current.deliveryDate),
    deliveryLocation: text(input.deliveryLocation ?? current.deliveryLocation),
    garageOutDate: text(input.garageOutDate ?? current.garageOutDate),
    garageReturnDate: text(input.garageReturnDate ?? current.garageReturnDate),
    spaFullSystemDone: typeof input.spaFullSystemDone === "boolean" ? input.spaFullSystemDone : boolValue(current.spaFullSystemDone),
    oilChangeDone: typeof input.oilChangeDone === "boolean" ? input.oilChangeDone : boolValue(current.oilChangeDone),
    decalRemovalDone: typeof input.decalRemovalDone === "boolean" ? input.decalRemovalDone : boolValue(current.decalRemovalDone),
    insuranceDone: typeof input.insuranceDone === "boolean" ? input.insuranceDone : boolValue(current.insuranceDone),
    financeCaseSubmitted: typeof input.financeCaseSubmitted === "boolean" ? input.financeCaseSubmitted : boolValue(current.financeCaseSubmitted),
    financeCaseSubmittedAt: text(input.financeCaseSubmittedAt ?? current.financeCaseSubmittedAt),
    financeCaseNote: text(input.financeCaseNote ?? current.financeCaseNote),
    financeAttachmentIds: Array.isArray(input.financeAttachmentIds)
      ? input.financeAttachmentIds.map((item) => text(item)).filter(Boolean)
      : stringArrayValue(current.financeAttachmentIds),
    alertSummary: text(input.alertSummary ?? ""),
    cancelReason: text(input.cancelReason ?? current.cancelReason),
    updatedAt: now,
    summary: deriveSummary(nextStatus === "ยกเลิก" ? "ยกเลิก" : nextWorkflowStatus || "ยอดจอง", null, null, current)
  };

  Object.assign(next, incrementRecordVersion(next));

  next.alertSummary = text(input.alertSummary ?? deriveAlertSummary(nextStatus === "ยกเลิก" ? "ยกเลิก" : next.workflowStatus || "ยอดจอง", null, null, next));

  if (input.status === "ยกเลิก" && !next.cancelReason) {
    next.cancelReason = "ผู้ใช้ยกเลิกรายการ";
  }

  store.records[index] = next;
  await writeStore(store);
  return next;
}

export async function cancelBookingDelivery(id: string, reason = "ผู้ใช้ยกเลิกรายการ") {
  return updateBookingDeliveryRecord({ id, status: "ยกเลิก", workflowStatus: "ยกเลิก", cancelReason: reason, alertSummary: "ยกเลิกรายการ" });
}

export async function countBookingDeliveryRecords() {
  return (await readStore()).records.length;
}

export async function countBookingDeliveryByStatus(status: BookingDeliveryStatus) {
  return (await readStore()).records.filter((record) => record.status === status).length;
}
