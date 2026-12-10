export const stockText = value => String(value ?? "").trim().normalize("NFKC");

const conditionRanks = new Map([
  ["surface-rust-verified", 1],
  ["hood-removed-verified", 2]
]);
const approvedLabels = new Set([...conditionRanks.keys(), "other-reviewed"]);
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

export function stockMayBeOffered(vehicle) {
  const status = stockText(vehicle?.status);
  return vehicle?.saleApproved !== false &&
    (status === "รอขาย" || status === "พร้อมขาย" || (status === "รอขาย-ลาน" && vehicle.saleApproved === true));
}

function engineLitres(vehicle) {
  const displacement = stockText(vehicle.engineDisplacement);
  if (/^\d\.\d$/.test(displacement)) return displacement;
  if (/^\d{3,4}$/.test(displacement)) return (Number(displacement) / 1000).toFixed(1);
  return stockText(vehicle.model).match(/(?:^|[^\d.])(\d\.\d)(?=$|[^\d.])/)?.[1];
}

function manualGear(value) {
  return /(?:เกียร์ธรรมดา|ธรรมดา|manual|^(?:[5-7])?m\/?t$)/i.test(stockText(value));
}

function searchIntent(text) {
  const value = stockText(text);
  const altis = /\baltis\b|อัลติส/i.test(value);
  const vehicleGroup = /เก๋ง\s*กลาง/.test(value) ? "เก๋งกลาง" : null;
  const manualFirst = /(?:เกียร์\s*ธรรมดา|\bmanual\b|\bmt\b)/i.test(value);
  const order = /(?:ราคาถูก|ราคาต่ำ|ประหยัดงบ)/.test(value) ? "price" : /รถสวย|สภาพดี/.test(value) ? "condition" : null;
  const conditionQuestion = /(?:สภาพ(?:รถ|เป็น|ยังไง)|ตำหนิ|เคยชน|น้ำท่วม|โครงสร้าง|สนิม|ฝากระโปรง)/.test(value);
  return {
    model: altis ? "altis" : vehicleGroup || manualFirst || order || conditionQuestion ? "" : value,
    vehicleGroup, manualFirst, order, conditionQuestion,
    engine: value.match(/(?:^|[^\d.])(\d\.\d)(?=$|[^\d.])/)?.[1]
  };
}

// The result has customer fields only. The stock's PDI facts stay in the internal projection.
export function searchCatalogStock(vehicles, query = {}) {
  if (typeof query === "string") query = searchIntent(query);
  const model = stockText(query.model).toLowerCase();
  const group = stockText(query.vehicleGroup).toLowerCase();
  const engine = stockText(query.engine);
  const matches = vehicles.filter(vehicle =>
    (!model || stockText(vehicle.model).toLowerCase().replace(/อัลติส/g, "altis").includes(model.replace(/อัลติส/g, "altis"))) &&
    (!group || stockText(vehicle.vehicleGroup).toLowerCase() === group) &&
    (!engine || engineLitres(vehicle) === engine)
  );
  const compare = query.order === "price"
    ? (left, right) => left.priceTHB - right.priceTHB
    : query.order === "condition"
      ? (left, right) => left.internalPdi.rank - right.internalPdi.rank || left.mileage - right.mileage
      : () => 0;
  const preferred = query.manualFirst ? matches.filter(vehicle => manualGear(vehicle.gear)) : matches;
  const alternatives = query.manualFirst ? matches.filter(vehicle => !manualGear(vehicle.gear)) : [];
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
