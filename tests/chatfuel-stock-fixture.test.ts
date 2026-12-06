import assert from "node:assert/strict";
import test from "node:test";
import {
  CHATFUEL_STOCK_FIXTURE,
  buildChatfuelThaiSummary,
  parseChatfuelStockFilters,
  searchChatfuelStock
} from "../lib/chatfuel-stock-fixture";

test("fixture contains exactly 10 mock vehicles and no real data dependency", () => {
  assert.equal(CHATFUEL_STOCK_FIXTURE.length, 10);
  assert.ok(CHATFUEL_STOCK_FIXTURE.every((vehicle) => vehicle.id.startsWith("MOCK-")));
});

test("search supports brand model year plate budget and mileage", () => {
  for (const [input, expectedId] of [
    [{ brand: "toyota", budget: 800000 }, "MOCK-001"],
    [{ model: "city" }, "MOCK-002"],
    [{ year: 2023 }, "MOCK-004"],
    [{ plate: "1 กข 1234" }, "MOCK-001"],
    [{ maxPrice: 500000 }, "MOCK-004"],
    [{ maxMileage: 20000 }, "MOCK-004"]
  ] as const) {
    const parsed = parseChatfuelStockFilters(input);
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.ok(searchChatfuelStock(parsed.filters).some((vehicle) => vehicle.id === expectedId));
  }
});

test("reserved sold and auction-preparation vehicles are always filtered out", () => {
  for (const query of ["Nissan", "BMW", "Mercedes-Benz"]) {
    const parsed = parseChatfuelStockFilters({ q: query });
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(searchChatfuelStock(parsed.filters).length, 0);
  }
});

test("invalid and empty requests fail validation", () => {
  assert.equal(parseChatfuelStockFilters({}).ok, false);
  assert.equal(parseChatfuelStockFilters({ year: "not-a-year" }).ok, false);
  assert.equal(parseChatfuelStockFilters({ budget: -1 }).ok, false);
  assert.equal(parseChatfuelStockFilters({ mileage: -1 }).ok, false);
});

test("Thai summary covers matches and no-results", () => {
  const parsed = parseChatfuelStockFilters({ model: "Camry" });
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.match(buildChatfuelThaiSummary(searchChatfuelStock(parsed.filters)), /พบรถ 1 คัน.*Camry.*789,000/);
  assert.match(buildChatfuelThaiSummary([]), /ไม่พบรถที่ตรงกับเงื่อนไข/);
});

