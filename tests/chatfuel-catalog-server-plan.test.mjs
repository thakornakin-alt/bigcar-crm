import assert from "node:assert/strict";
import test from "node:test";
import XLSX from "xlsx";
import { findServerRt, parseConfirmedRt, planCrmServerCatalog, pauseCount } from "../scripts/chatfuel-catalog-server-plan.mjs";
import { planCatalogChanges, summarizeServerCatalogPlan } from "../scripts/chatfuel-catalog-preview.mjs";

const time = Date.parse("2026-12-11T05:00:00Z");
const imported = new Date(time - 900_000).toISOString();
const marker = { version: "fixture@1", sourceName: "Pricing.xlsx", updatedAt: imported };
const secret = "fixture-catalog-identity-key-over-32";
const row = {
  plate: "กข 1", status: "รอขาย", brand: "Toyota", model: "Altis 1.6", year: "2021", color: "เทา", gear: "AT",
  mileage: 50000, parkingLocation: "สาขาทดสอบ", vehicleGroup: "เก๋งกลาง", pdiNote: "", importedAt: imported,
  customerName: "private customer", vin: "PRIVATEVIN123456789", engineNo: "PRIVATE-ENGINE", saleName: "private salesperson"
};
const bytes = (...entries) => {
  const book = XLSX.utils.book_new();
  const table = [["ทะเบียน", "ราคาเสนอขายRT", "สถานะ", "หมายเหตุ PDI"], ...entries];
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(table), "Stock");
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
};
const original = parseConfirmedRt(bytes(["กข 1", 399000, "รอขาย", 0]));
const ok = json => ({ ok: true, json: async () => json });

function dependencies(overrides = {}) {
  return {
    readMarker: async () => marker, readSnapshot: async () => null,
    readImportIntegrity: async () => ({ status: "complete", sourceName: marker.sourceName, completedAt: imported,
      startedAt: imported, expectedTotal: 1, persistedTotal: 1 }),
    readColumns: async sheet => sheet === "StockInventory" ? [row] : [],
    readStore: async name => ({
      "line-reservations.json": { byPlate: {} }, "booking-delivery.json": { records: [] },
      "realtime-booking-v2.json": { queue: [] }, "stock-import-staging.json": null
    })[name],
    readOriginal: async () => original, readCatalog: async () => [],
    identitySecret: secret, botID: "fixture", now: () => time, ...overrides
  };
}

test("direct import recovers exact RT and PDI zero without staging, ignores Delay7Days and rejects ambiguity", async () => {
  const docs = new Map([
    ["current", { subject: "Pricing Status Update", bytes: bytes(["กข 1", 399000, "รอขาย", 0]) }],
    ["delay", { subject: "Pricing Delay7Days", bytes: bytes(["กข 1", 99999, "รอขาย", 0]) }]
  ]);
  const fetchImpl = async target => {
    const url = new URL(target);
    const id = url.pathname.split("/").at(-1);
    if (id === "messages") return ok({ messages: [...docs.keys()].map(id => ({ id })) });
    const doc = docs.get(id);
    return ok({
      internalDate: String(Date.parse(imported) - 10_000),
      payload: { headers: [{ name: "Subject", value: doc.subject }, { name: "From", value: "Stock <sirinada.p@tgh.co.th>" }],
        parts: [{ filename: marker.sourceName, body: { data: doc.bytes.toString("base64url") } }] }
    });
  };
  const stock = new Map([["กข1", row]]);
  const read = () => findServerRt({ token: "fixture", marker, stock, staging: null, fetchImpl });
  assert.deepEqual((await read()).get("กข1"), { plate: "กข 1", price: 399000, status: "รอขาย", pdiNote: 0 });
  docs.set("other", { subject: "Pricing", bytes: bytes(["กข 1", 499000, "รอขาย", 0]) });
  await assert.rejects(read(), /rt-workbook-unverified/);
});

test("server accepts a readable empty LINE store and reconstructs a snapshot at the confirmed version", async () => {
  let rebuilt;
  const result = await planCrmServerCatalog(dependencies({ saveSnapshot: async value => { rebuilt = value; } }));
  assert.deepEqual(result.counts, { create: 1, update: 0, withdraw: 0 });
  assert.equal(result.conditionReviewPending, 0);
  assert.equal(rebuilt.version, marker.version);
  assert.equal(rebuilt.updatedAt, marker.updatedAt);
  assert.equal(rebuilt.vehicles[0].pdiNote, 0);
  assert.doesNotMatch(JSON.stringify(rebuilt), /private customer|PRIVATEVIN|PRIVATE-ENGINE|private salesperson/);
});

test("server differentiates finance reservations, cancellation, sale and required source outages", async () => {
  const payload = { stock: { ...marker, vehicles: [{ ...row, ราคาเสนอขายRT: 399000, pdiNote: 0 }], total: 1 },
    marker, identitySecret: secret };
  const ownedPlan = planCatalogChanges(payload.stock, marker, { byPlate: {} }, new Map(), secret, time);
  const owned = { ...ownedPlan.actions[0].product, id: "owned", __typename: "GoodsProduct" };
  const unrelated = { id: "other", title: "Other", __typename: "GoodsProduct", isAvailable: true, images: [] };
  const catalog = [owned, unrelated];
  const fixture = dependencies();
  const withDelivery = status => dependencies({ readCatalog: async () => catalog, readStore: async name =>
    name === "booking-delivery.json" ? { records: [{ plate: "กข 1", workflowStatus: status }] } : fixture.readStore(name) });
  const finance = await planCrmServerCatalog(withDelivery("รอผลไฟแนนซ์"));
  assert.equal(finance.counts.withdraw, 1);
  assert.equal(finance.blockedByFeed["booking-delivery"], 1);
  const cancelled = await planCrmServerCatalog(withDelivery("ยกเลิก"));
  assert.equal(cancelled.unchanged, 1);
  const sale = await planCrmServerCatalog(dependencies({ readCatalog: async () => catalog,
    readColumns: async sheet => sheet === "StockInventory" ? [row] : sheet === "SalesReports"
      ? [{ plate: "กข 1", status: "confirmed" }] : [] }));
  assert.equal(sale.counts.withdraw, 1);
  assert.equal(sale.blockedByFeed["crm-sales"], 1);
  assert.equal(pauseCount(catalog, secret), 1);
  const disabled = summarizeServerCatalogPlan(payload,
    { byPlate: { booked: { active: true, plateNormalized: "กข1" } } }, "fixture",
    [{ ...owned, isAvailable: false }, unrelated], time);
  assert.equal(disabled.counts.withdraw, 0);
  await assert.rejects(planCrmServerCatalog(dependencies({ readStore: async name =>
    name === "line-reservations.json" ? null : fixture.readStore(name) })), /source-unavailable:line/);
  await assert.rejects(planCrmServerCatalog(dependencies({ readColumns: async sheet => {
    if (sheet === "SalesReports") throw new Error("fixture unavailable");
    return sheet === "StockInventory" ? [row] : [];
  } })), /unavailable/);
});

test("server rejects expired, mismatched or superseded inventory and never saves a stale snapshot", async () => {
  await assert.rejects(planCrmServerCatalog(dependencies({ now: () => time + 49 * 3600_000 })), /stock-stale-or-unconfirmed/);
  await assert.rejects(planCrmServerCatalog(dependencies({
    readSnapshot: async () => ({ ...marker, total: 1, vehicles: [{ ...row, status: "ขายแล้ว" }] })
  })), /snapshot-version-mismatch/);
  let reads = 0;
  await assert.rejects(planCrmServerCatalog(dependencies({
    readMarker: async () => reads++ === 0 ? marker : { ...marker, version: "new" },
    saveSnapshot: async () => assert.fail("must not save a superseded snapshot")
  })), /stock-version-changed/);
});
