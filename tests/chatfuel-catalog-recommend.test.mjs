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
  { ...base, plate: "TEST10", model: "Altis 1.8", status: "รอขาย-ลาน", saleApproved: true },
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
