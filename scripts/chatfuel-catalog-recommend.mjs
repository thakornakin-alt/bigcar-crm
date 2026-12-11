export const stockText = value => String(value ?? "").trim().normalize("NFKC");

const conditionRanks = new Map([
  ["surface-rust-verified", 1],
  ["hood-removed-verified", 2]
]);
const approvedLabels = new Set([...conditionRanks.keys(), "corrosion-verified", "other-reviewed"]);
const verifiedFacts = new Map([
  ["surface-rust-verified", "พบคราบสนิมผิวช่วงล่าง ตรวจยืนยันแล้วว่าไม่มีการผุ"],
  ["hood-removed-verified", "มีบันทึกว่าฝากระโปรงหน้าถูกถอด"]
]);
const verifyCondition = "มีข้อมูลสภาพรถที่ต้องยืนยันกับทีมขาย โปรดตรวจสอบและขอให้แจ้งข้อบกพร่องสำคัญก่อนตัดสินใจซื้อ";

function publicFacts(values) {
  if (!Array.isArray(values) || values.some(value => typeof value !== "string" || !value.trim())) {
    throw new Error("Invalid reviewed condition statement");
  }
  return [...new Set(values.map(value => value.trim()))];
}

export function conditionForStock(rawPdi, review) {
  const note = stockText(rawPdi);
  if (review !== undefined && review !== null && (
    typeof review !== "object" || Array.isArray(review) || review.verified !== true ||
    !approvedLabels.has(review.classification)
  )) throw new Error("Condition review requires a verified classification");

  const materialDefects = review ? publicFacts(review.materialDefects) : [];
  if (review?.classification === "corrosion-verified" && !materialDefects.length) {
    throw new Error("Verified corrosion requires a customer-facing material disclosure");
  }
  if (review?.classification === "surface-rust-verified" && materialDefects.some(fact => /ผุ/.test(fact))) {
    throw new Error("Surface rust classification conflicts with the corrosion disclosure");
  }
  const otherFacts = review ? [...new Set([
    verifiedFacts.get(review.classification), ...publicFacts(review.otherFacts)
  ].filter(Boolean))] : [];
  const pending = !review && note !== "0";
  const rank = materialDefects.length ? 4
    : note === "0" ? 0
    : conditionRanks.get(review?.classification) ?? 3;
  const noMajorFinding = note === "0" && !materialDefects.length
    ? ["PDI ตรวจแล้วไม่พบปัญหาสำคัญด้านโครงสร้าง เครื่องยนต์ และเกียร์"]
    : [];
  return {
    internalPdi: { note: String(rawPdi ?? ""), rank },
    materialDefects,
    conditionReply: [...noMajorFinding, ...materialDefects, ...otherFacts, ...(pending ? [verifyCondition] : [])],
    conditionReviewPending: pending
  };
}

export function yardExpiry(value) {
  const parts = typeof value === "string" && value.match(/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/);
  if (!parts) return NaN;
  const date = Date.parse(parts[1]);
  return Number.isFinite(date) && new Date(date).toISOString().startsWith(parts[1]) ? Date.parse(value) : NaN;
}

export function stockMayBeOffered(vehicle, now = Date.now()) {
  const status = stockText(vehicle?.status);
  return vehicle?.saleApproved !== false &&
    (status === "รอขาย" || status === "พร้อมขาย" ||
      (status === "รอขาย-ลาน" && vehicle.saleApproved === true && yardExpiry(vehicle.yardApprovalExpiresAt) > now));
}

function engineLitres(vehicle) {
  const displacement = stockText(vehicle.engineDisplacement);
  if (/^\d\.\d$/.test(displacement)) return displacement;
  if (/^\d{3,4}$/.test(displacement)) return (Number(displacement) / 1000).toFixed(1);
  return stockText(vehicle.model).match(/(?:^|[^\d.])(\d\.\d)(?=$|[^\d.])/)?.[1];
}

const groupPatterns = [
  ["กระบะแคป", /(?:รถ)?(?:กระบะ\s*(?:แคป|แค็บ|แคบ|สองประตูแคป)|\b(?:smart|extra|space)\s*cab\b)/i],
  ["เก๋งกลาง", /(?:รถ)?เก๋ง\s*กลาง/i],
  ["กระบะสี่ประตู", /(?:รถ)?กระบะ\s*(?:4|สี่)\s*ประตู|\bdouble\s*cab\b/i],
  ["กระบะตอนเดียว", /(?:รถ)?กระบะ\s*(?:ตอนเดียว|ตอนเดี่ยว)|\bsingle\s*cab\b/i],
  ["เก๋งเล็ก", /(?:รถ)?เก๋ง\s*เล็ก/i],
  ["เก๋งใหญ่", /(?:รถ)?เก๋ง\s*ใหญ่/i],
  ["รถครอบครัว", /รถ\s*ครอบครัว|\bmpv\b/i],
  ["รถหรู", /รถ\s*หรู|\bluxury\b/i],
  ["รถบรรทุก", /รถ\s*บรรทุก|\btruck\b/i],
  ["กระบะ", /(?:รถ)?กระบะ/i],
  ["suv", /\bsuv\b/i]
];
const manualPattern = /(?:เกียร์\s*ธรรมดา|ธรรมดา|\bmanual\b|\b(?:[5-7])?m\/?t\b)/i;
const automaticPattern = /(?:เกียร์\s*(?:ออโต้|อัตโนมัติ)|ออโต้|อัตโนมัติ|\bautomatic\b|\b(?:[4-9])?a\/?t\b|\bcvt\b)/i;
const moneyAmount = "(\\d[\\d,]*(?:\\.\\d+)?)\\s*(ล้าน|แสน|หมื่น|พัน)?";
const budgetPattern = new RegExp(`(?:งบ(?:ประมาณ)?|ราคา)\\s*(?:ไม่เกิน|ไม่ถึง|สูงสุด|ต่ำกว่า)?\\s*${moneyAmount}\\s*(?:บาท)?`, "i");
const mileagePattern = /(?:เลขไมล์|ไมล์)\s*(?:ไม่เกิน|ไม่ถึง|สูงสุด|ต่ำกว่า)?\s*(\d[\d,]*(?:\.\d+)?)\s*(แสน|หมื่น|พัน)?\s*(?:กม\.?|กิโลเมตร)?/i;
const yearPattern = /ปี(?:จดทะเบียน)?\s*(\d{4})(?:\s*[-–]\s*(\d{4}))?/i;
const enginePattern = /\b(\d\.\d)\b/;
const conditionQuestionPattern = /(?:สภาพ(?:รถ|เป็น|ยังไง)[^?]*|มีตำหนิไหม|เคยชนไหม|เคยน้ำท่วมไหม|ตรวจสภาพ)/;
const priceOrderPattern = /ราคาถูก|ราคาต่ำ|ประหยัดงบ/;
const conditionOrderPattern = /รถสวย|สภาพดี/;

const normalizedModel = value => stockText(value).toLowerCase().replace(/อัลติส/g, "altis").replace(/\s+/g, " ");
const searchWords = value => ` ${normalizedModel(value).replace(/[^\p{L}\p{M}\d]+/gu, " ").trim()} `;
const canonicalGroup = value => groupPatterns.find(([, pattern]) => pattern.test(stockText(value)))?.[0] ?? normalizedModel(value);
const normalizedGear = value => manualPattern.test(stockText(value)) ? "manual"
  : automaticPattern.test(stockText(value)) ? "automatic" : normalizedModel(value);
const yearValue = value => Number(value) >= 2400 ? Number(value) - 543 : Number(value);
const amount = (value, unit) => Number(String(value).replace(/,/g, "")) *
  ({ ล้าน: 1_000_000, แสน: 100_000, หมื่น: 10000, พัน: 1000 }[unit] ?? 1);

function searchIntent(text) {
  let remaining = stockText(text);
  const take = pattern => {
    const match = remaining.match(pattern);
    if (match) remaining = remaining.replace(pattern, " ").trim();
    return match;
  };
  const group = groupPatterns.find(([, pattern]) => pattern.test(remaining));
  if (group) take(group[1]);
  const gear = take(manualPattern) ? "manual" : take(automaticPattern) ? "automatic" : null;
  const budget = take(budgetPattern);
  const mileage = take(mileagePattern);
  const year = take(yearPattern);
  const trim = take(/รุ่นย่อย\s*([\p{L}\d][\p{L}\d.-]*(?:\s+(?:sport|plus))?)/iu);
  const engine = take(enginePattern);
  const order = take(priceOrderPattern) ? "price" : take(conditionOrderPattern) ? "condition" : null;
  const conditionQuestion = Boolean(take(conditionQuestionPattern));
  remaining = remaining.replace(/^(?:หา|ขอ|อยากได้|ต้องการ)\s*/, "").replace(/[?？]/g, "").trim();
  return {
    model: remaining, vehicleGroup: group?.[0], trim: trim?.[1], gear, engine: engine?.[1],
    maxPrice: budget ? amount(budget[1], budget[2]) : undefined,
    maxMileage: mileage ? amount(mileage[1], mileage[2]) : undefined,
    minYear: year ? yearValue(year[1]) : undefined, maxYear: year ? yearValue(year[2] ?? year[1]) : undefined,
    includeGearAlternatives: gear === "manual", order, conditionQuestion
  };
}

function within(value, min, max) {
  if (min == null && max == null) return true;
  return Number.isFinite(value) && (min == null || value >= min) && (max == null || value <= max);
}

// The result has customer fields only. The stock's PDI facts stay in the internal projection.
export function searchCatalogStock(vehicles, query = {}) {
  if (typeof query === "string") query = searchIntent(query);
  if (!query || typeof query !== "object" || Array.isArray(query)) throw new Error("Invalid Catalog search");
  const numeric = ["minPrice", "maxPrice", "minMileage", "maxMileage", "minYear", "maxYear", "year"];
  if (numeric.some(field => query[field] != null && (!Number.isFinite(query[field]) || query[field] < 0))) {
    throw new Error("Invalid Catalog search bounds");
  }
  const model = normalizedModel(query.model);
  const trim = normalizedModel(query.trim);
  const group = canonicalGroup(query.vehicleGroup);
  const engine = stockText(query.engine);
  const gear = query.manualFirst ? "manual" : normalizedGear(query.gear);
  const minYear = query.year ?? query.minYear;
  const maxYear = query.year ?? query.maxYear;
  const matches = vehicles.filter(vehicle =>
    (!model || normalizedModel(`${vehicle.model} ${vehicle.trim ?? ""}`).includes(model)) &&
    (!trim || (vehicle.trim ? searchWords(vehicle.trim) === searchWords(trim)
      : searchWords(vehicle.model).includes(searchWords(trim)))) &&
    (!group || canonicalGroup(vehicle.vehicleGroup) === group) &&
    (!engine || engineLitres(vehicle) === engine) &&
    within(vehicle.priceTHB, query.minPrice, query.maxPrice) &&
    within(vehicle.mileage, query.minMileage, query.maxMileage) &&
    within(yearValue(vehicle.year), minYear == null ? null : yearValue(minYear), maxYear == null ? null : yearValue(maxYear))
  );
  const compare = query.order === "price"
    ? (left, right) => left.priceTHB - right.priceTHB
    : query.order === "condition"
      ? (left, right) => left.internalPdi.rank - right.internalPdi.rank || left.mileage - right.mileage
      : () => 0;
  const preferred = gear ? matches.filter(vehicle => normalizedGear(vehicle.gear) === gear) : matches;
  const alternatives = gear && (query.includeGearAlternatives || query.manualFirst)
    ? matches.filter(vehicle => normalizedGear(vehicle.gear) !== gear) : [];
  const customerView = vehicle => ({
    ...vehicle.customerDisplay,
    materialDefects: vehicle.materialDefects,
    conditionReviewPending: vehicle.conditionReviewPending,
    ...(query.conditionQuestion ? { conditionFacts: vehicle.conditionReply } : {})
  });
  return {
    matches: preferred.sort(compare).map(customerView),
    alternatives: alternatives.sort(compare).map(customerView)
  };
}
