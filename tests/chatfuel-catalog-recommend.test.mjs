import assert from "node:assert/strict";
import test from "node:test";
import { planCatalogChanges, planStockEligibility } from "../scripts/chatfuel-catalog-preview.mjs";
import { searchCatalogStock } from "../scripts/chatfuel-catalog-recommend.mjs";

const now = Date.now();
const marker = { version: "test-catalog", updatedAt: new Date(now).toISOString() };
const reservations = { byPlate: { active: { plateNormalized: "TEST8", active: true } } };
const base = {
  brand: "Toyota", year: "2022", gear: "AT", parkingLocation: "สาขาทดสอบ", color: "ดำ", mileage: 30000,
  status: "รอขาย", "ราคาเสนอขายRT": 500000, pdiNote: 0, vehicleGroup: "เก๋งกลาง"
};
const review = (classification, materialDefects = []) => ({
  verified: true, classification, materialDefects, otherFacts: []
});
const vehicles = [
  { ...base, plate: "TEST1", model: "Altis 1.8", mileage: 10000 },
  { ...base, plate: "TEST2", model: "Altis 1.6", gear: "MT", mileage: 31000, "ราคาเสนอขายRT": 420000,
    pdiNote: "raw surface rust note", conditionReview: review("surface-rust-verified") },
  { ...base, plate: "TEST3", model: "Altis 1.6", mileage: 8000, "ราคาเสนอขายRT": 390000,
    pdiNote: "raw hood note", conditionReview: review("hood-removed-verified") },
  { ...base, plate: "TEST4", model: "Altis 1.6", mileage: 3000, "ราคาเสนอขายRT": 300000,
    pdiNote: "raw damage note", conditionReview: review("other-reviewed", ["มีประวัติน้ำท่วม", "โครงสร้างเสียหาย"]) },
  { ...base, plate: "TEST5", model: "Civic", pdiNote: "raw pending note" },
  { ...base, plate: "TEST6", model: "City", vehicleGroup: "เก๋งเล็ก" },
  { ...base, plate: "TEST7", model: "Altis 1.6", status: "ขายแล้ว" },
  { ...base, plate: "TEST8", model: "Altis 1.6" },
  { ...base, plate: "TEST9", model: "Altis 1.8", status: "รอขาย-ลาน" },
  { ...base, plate: "TEST10", model: "Altis 1.8", status: "รอขาย-ลาน", saleApproved: true,
    yardApprovalExpiresAt: new Date(now + 60_000).toISOString() },
  { ...base, plate: "TEST11", model: "Altis 1.6", saleApproved: false },
  { ...base, plate: "TEST12", model: "Altis 1.8", mileage: 7000 }
];
const stock = { ...marker, total: vehicles.length, vehicles };
const { products } = planStockEligibility(stock, marker, reservations, now);
const plates = rows => rows.map(row => row.plate);

test("matches all eligible Altis, engine and group, with separate manual-gear alternatives", () => {
  assert.deepEqual(plates(searchCatalogStock(products, "Altis").matches), [
    "TEST1", "TEST2", "TEST3", "TEST4", "TEST10", "TEST12"
  ]);
  assert.deepEqual(plates(searchCatalogStock(products, "Altis 1.6").matches), ["TEST2", "TEST3", "TEST4"]);
  assert.equal(searchCatalogStock(products, "เก๋งกลาง").matches.length, 7);
  const manual = searchCatalogStock(products, "Altis 1.6 เกียร์ธรรมดา");
  assert.deepEqual(plates(manual.matches), ["TEST2"]);
  assert.deepEqual(plates(manual.alternatives), ["TEST3", "TEST4"]);
});

test("ranks inspected condition then mileage, or puts price first", () => {
  assert.deepEqual(plates(searchCatalogStock(products, "Altis รถสวย").matches), [
    "TEST12", "TEST1", "TEST10", "TEST2", "TEST3", "TEST4"
  ]);
  assert.deepEqual(plates(searchCatalogStock(products, "Altis 1.6 ราคาถูก").matches), ["TEST4", "TEST3", "TEST2"]);
});

test("displays only public fields and reviewed defects, with factual condition responses", () => {
  const listing = searchCatalogStock(products, "Altis 1.6").matches;
  assert.equal(listing[0].parkingLocation, "สาขาทดสอบ");
  assert.doesNotMatch(JSON.stringify(listing), /raw|สนิม|ฝากระโปรง|internalPdi/);
  assert.deepEqual(listing[2].materialDefects, ["มีประวัติน้ำท่วม", "โครงสร้างเสียหาย"]);
  const direct = searchCatalogStock(products, "Altis สภาพเป็นอย่างไร").matches;
  assert.match(direct.find(row => row.plate === "TEST1").conditionFacts.join(" "), /โครงสร้าง เครื่องยนต์ และเกียร์/);
  assert.match(direct.find(row => row.plate === "TEST2").conditionFacts.join(" "), /คราบสนิมผิว.*ไม่มีการผุ/);
  const hood = direct.find(row => row.plate === "TEST3").conditionFacts.join(" ");
  assert.match(hood, /ฝากระโปรงหน้าถูกถอด/);
  assert.doesNotMatch(hood, /ชน|เปลี่ยน|ซ่อม/);
  assert.match(searchCatalogStock(products, { model: "Civic", conditionQuestion: true }).matches[0].conditionFacts[0], /ยืนยันกับทีมขาย/);
  assert.equal(products.find(row => row.plate === "TEST4").internalPdi.note, "raw damage note");
  const plan = planCatalogChanges(stock, marker, reservations, new Map(), "test-identity-secret-with-enough-length", now);
  const damage = plan.actions.find(action => action.product?.description.includes("TEST4"));
  assert.match(damage.product.description, /มีประวัติน้ำท่วม.*โครงสร้างเสียหาย/);
  assert.doesNotMatch(JSON.stringify(plan.actions), /raw|internalPdi/);
});

test("applies group, model, trim, gear, budget, year and mileage together", () => {
  const pickup = {
    ...base, model: "Hilux Revo 2.4", vehicleGroup: "กระบะแค็บ", trim: "Smart", gear: "MT",
    year: "2021", mileage: 70000, "ราคาเสนอขายRT": 450000
  };
  const rows = [
    { ...pickup, plate: "PICK1" },
    { ...pickup, plate: "PICK2", vehicleGroup: "กระบะสี่ประตู" },
    { ...pickup, plate: "PICK3", model: "D-Max 1.9" },
    { ...pickup, plate: "PICK4", trim: "Smart Plus" },
    { ...pickup, plate: "PICK5", gear: "AT" },
    { ...pickup, plate: "PICK6", "ราคาเสนอขายRT": 500001 },
    { ...pickup, plate: "PICK7", year: "2020" },
    { ...pickup, plate: "PICK8", mileage: 80001 },
    { ...base, plate: "CAR1", model: "Altis 1.6", gear: "MT" }
  ];
  const { products: available } = planStockEligibility({ ...marker, total: rows.length, vehicles: rows }, marker, reservations, now);
  const query = "กระบะแคป Hilux Revo 2.4 รุ่นย่อย Smart เกียร์ธรรมดา งบไม่เกิน 5 แสน ปี 2564 เลขไมล์ไม่เกิน 8 หมื่น";
  assert.deepEqual(plates(searchCatalogStock(available, query).matches), ["PICK1"]);
  assert.deepEqual(plates(searchCatalogStock(available, query).alternatives), ["PICK5"]);
  assert.deepEqual(plates(searchCatalogStock(available, {
    vehicleGroup: "กระบะแคป", model: "Hilux Revo", trim: "Smart", engine: "2.4", gear: "manual",
    maxPrice: 500000, year: 2021, maxMileage: 80000
  }).matches), ["PICK1"]);
  assert.deepEqual(plates(searchCatalogStock(available, "กระบะแคปเกียร์ธรรมดา").matches), [
    "PICK1", "PICK3", "PICK4", "PICK6", "PICK7", "PICK8"
  ]);
});

test("keeps PDI surface rust and verified corrosion distinct without withdrawing either vehicle", () => {
  const split = [
    { ...base, model: "Altis", plate: "RUST1", pdiNote: "surface note", conditionReview: review("surface-rust-verified") },
    { ...base, model: "Altis", plate: "RUST2", pdiNote: "corrosion note",
      conditionReview: review("corrosion-verified", ["ตรวจพบการผุที่ช่วงล่าง"]) }
  ];
  const input = { ...marker, total: split.length, vehicles: split };
  const { products: available } = planStockEligibility(input, marker, reservations, now);
  const result = searchCatalogStock(available, { order: "condition", conditionQuestion: true }).matches;
  assert.deepEqual(plates(result), ["RUST1", "RUST2"]);
  assert.match(result[0].conditionFacts.join(" "), /คราบสนิมผิว.*ไม่มีการผุ/);
  assert.deepEqual(result[1].materialDefects, ["ตรวจพบการผุที่ช่วงล่าง"]);
  split[1].conditionReview = review("surface-rust-verified", ["ตรวจพบการผุที่ช่วงล่าง"]);
  assert.throws(() => planStockEligibility(input, marker, reservations, now), /conflicts/);
});

test("yard approvals are per plate, timezone-qualified, and expire at the exact instant", () => {
  const approved = { ...base, status: "รอขาย-ลาน", saleApproved: true, model: "Altis" };
  const rows = [
    { ...approved, plate: "YARD1", yardApprovalExpiresAt: new Date(now + 1).toISOString() },
    { ...approved, plate: "YARD2", yardApprovalExpiresAt: new Date(now).toISOString() },
    { ...approved, plate: "YARD3" },
    { ...approved, plate: "YARD4", yardApprovalExpiresAt: "2026-12-31T12:00:00" },
    { ...approved, plate: "YARD5", yardApprovalExpiresAt: "2027-02-30T12:00:00+07:00" },
    { ...approved, plate: "YARD6", saleApproved: false, yardApprovalExpiresAt: new Date(now + 60000).toISOString() }
  ];
  const input = { ...marker, total: rows.length, vehicles: rows };
  assert.deepEqual(plates(planStockEligibility(input, marker, reservations, now).products), ["YARD1"]);
  assert.equal(planStockEligibility(input, marker, reservations, now + 1).totalEligible, 0);
});
