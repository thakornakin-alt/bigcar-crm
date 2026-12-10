import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import XLSX from "xlsx";
import { createCrmReaders, createOriginalRtReader, readCrmCatalogInput } from "../scripts/chatfuel-catalog-crm-source.mjs";
import { summarizeCatalogPlan } from "../scripts/chatfuel-catalog-preview.mjs";

const now = Date.parse("2026-12-10T10:00:00Z");
const importedAt = "2026-12-10 16:58:00";
const testJwt = role => "header." + Buffer.from(JSON.stringify({
  role, sub: "c20cd581-ce2e-46cf-9349-5769298f1d1b"
})).toString("base64url") + ".test-signature";
const scope = {
  spreadsheetID: "test-sheet", sheetsToken: "test-sheet-token",
  supabaseOrigin: "https://test.supabase.co", supabaseKey: "sb_publishable_test", supabaseReadToken: testJwt("bigcar_catalog_reader")
};
const response = data => ({ ok: true, json: async () => data });

test("fetches only selected Google Sheet columns and scoped store key with GET", async () => {
  assert.throws(() => createCrmReaders({ ...scope, supabaseReadToken: testJwt("service_role") }), /Scoped/);
  assert.throws(() => createCrmReaders({ ...scope, supabaseReadToken: testJwt("authenticated") }), /Scoped/);
  assert.throws(() => createCrmReaders({ ...scope, supabaseKey: "sb_secret_fixture" }), /Scoped/);
  const reads = [];
  const readers = createCrmReaders({
    ...scope,
    fetchImpl: async (url, request) => {
      assert.equal(request.method, "GET");
      assert.equal(request.redirect, "error");
      reads.push(new URL(url));
      if (url.includes("values:batchGet")) return response({ valueRanges: [
        { values: [["กข 1"]] }, { values: [["draft"]] }
      ] });
      if (url.includes("sheets.googleapis.com")) return response({ values: [["Plate", "CustomerName", "Status"]] });
      return response({ storeUpdatedAt: "2026-12-10T10:00:00Z", byPlate: {} });
    }
  });
  assert.deepEqual(await readers.readColumns("BookingReports", { plate: "Plate", status: "Status" }), [
    { plate: "กข 1", status: "draft" }
  ]);
  assert.deepEqual(reads[1].searchParams.getAll("ranges"), ["BookingReports!A2:A", "BookingReports!C2:C"]);
  assert.deepEqual(await readers.readStore("line-reservations.json"), {
    storeUpdatedAt: "2026-12-10T10:00:00Z", byPlate: {}
  });
  assert.equal(reads[2].pathname, "/rest/v1/rpc/catalog_read_store");
  assert.equal(reads[2].searchParams.get("requested_key"), "line-reservations.json");
  await assert.rejects(readers.readStore("unrelated.json"), /outside the reader scope/);
});

test("matches Gmail attachment to confirmed staging checksum and reads the explicit RT column", async () => {
  const book = XLSX.utils.book_new();
  const rows = [[], [], [], [], ["ทะเบียน", "ราคา", "ราคาเสนอขายRT"], ["กข 1", 999999, 400000]];
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Stock");
  const bytes = XLSX.write(book, { type: "buffer", bookType: "xlsx" });
  const item = {
    id: "confirmed", status: "Confirmed", source: "gmail", fileName: "stock.xlsx",
    checksum: createHash("sha256").update(bytes).digest("hex"),
    confirmedAt: "2026-12-10T09:58:15Z", emailTime: "2026-12-10T09:40:00Z"
  };
  const readOriginalRt = createOriginalRtReader({
    gmailToken: "test-mail-token",
    readStore: async key => {
      assert.equal(key, "stock-import-staging.json");
      return { latestConfirmedId: item.id, items: [item] };
    },
    fetchImpl: async (url, request) => {
      assert.equal(request.method, "GET");
      if (url.includes("messages?q=")) return response({ messages: [{ id: "mail" }] });
      return response({
        internalDate: String(Date.parse(item.emailTime)),
        payload: { parts: [{ filename: item.fileName, body: { data: bytes.toString("base64url") } }] }
      });
    }
  });
  const input = { importedAt: "2026-12-10T09:58:00Z" };
  assert.deepEqual(await readOriginalRt(input), new Map([["กข1", 400000]]));
  item.checksum = "0".repeat(64);
  await assert.rejects(readOriginalRt(input), /could not be verified/);
});

test("combines booked and sold plates with current stock in memory, refusing incomplete or unproven feeds", async () => {
  const stock = [1, 2, 3, 4, 5, 6].map(n => ({
    plate: "กข " + n, brand: "Toyota", model: "Yaris", year: "2022", mileage: 20000,
    pdiNote: n === 6 ? "internal source note" : "", parkingLocation: "internal location",
    status: "รอขาย", importedAt, "ราคาเสนอขายRT": 400000
  }));
  const stores = {
    "line-reservations.json": {
      storeUpdatedAt: "2026-12-10T09:59:00Z", byPlate: { active: { active: true, plateNormalized: "กข2" } }
    },
    "realtime-booking-v2.json": {
      storeUpdatedAt: "2026-12-10T09:59:00Z", queue: [{ status: "BOOKED", plate: "กข 3" }]
    },
    "booking-delivery.json": { records: [{ status: "ยอดจอง", plate: "กข 4" }] }
  };
  const options = {
    readColumns: async sheet => ({
      StockInventory: stock,
      BookingReports: [{ plate: "กข 1", status: "send_cancelled" }],
      SalesReports: [{ plate: "กข 5", status: "draft" }]
    })[sheet],
    readStore: async name => stores[name],
    extraFeeds: [],
    coverage: {
      inventoryReference: "fixture channel inventory", inventoryReviewedAt: new Date(now).toISOString(),
      inventoryValidUntil: new Date(now + 3600000).toISOString(),
      channels: Object.entries({
        line: ["กข2"], "realtime-bookings": ["กข3"], "crm-bookings": ["กข4"], "crm-sales": ["กข5"],
        "legacy-realtime": null
      }).map(([name, blockedPlates]) => ({
        name, blockedPlates, state: blockedPlates ? "active" : "inactive", method: "authoritative-reconciliation",
        reference: "fixture authoritative source", checkedAt: new Date(now).toISOString()
      }))
    }
  };
  const clock = () => now;
  const input = await readCrmCatalogInput(options, clock);
  assert.equal(input.stock.vehicles.at(-1).pdiNote, "internal source note");
  const result = summarizeCatalogPlan({ ...input, identitySecret: "test-identity-secret-with-enough-length" }, "bot", [], now);
  assert.equal(result.totalEligible, 2);
  assert.deepEqual(result.blockedByFeed, { line: 1, "realtime-bookings": 1, "crm-bookings": 1, "crm-sales": 1 });
  assert.equal(result.conditionReviewPending, 2);
  stock.forEach(row => { row.importedAt = "2026-12-10 9:54:48"; });
  assert.equal((await readCrmCatalogInput(options, clock)).marker.updatedAt, "2026-12-10T02:54:48.000Z");
  stock[1].status = "รอขาย-ลาน";
  stock[0].pdiNote = "0";
  const next = await readCrmCatalogInput(options, clock);
  const nextResult = summarizeCatalogPlan({ ...next, identitySecret: "test-identity-secret-with-enough-length" }, "bot", [], now);
  assert.equal(nextResult.totalEligible, 2);
  assert.equal(nextResult.excluded.status, 1);
  assert.equal(nextResult.conditionReviewPending, 1);
  await assert.rejects(readCrmCatalogInput(options, () => now + 49 * 3600_000), /stale/);
  delete stock[0]["ราคาเสนอขายRT"];
  await assert.rejects(readCrmCatalogInput(options, clock), /explicit RT/);
  stock[0]["ราคาเสนอขายRT"] = 400000;
  stores["line-reservations.json"].byPlate = {};
  await assert.rejects(readCrmCatalogInput(options, clock), /differs from independent/);
  stores["line-reservations.json"].byPlate = { active: { active: true, plateNormalized: "กข2" } };
  stores["realtime-booking-v2.json"].storeUpdatedAt = "2026-07-14T07:00:00Z";
  assert.equal((await readCrmCatalogInput(options, clock)).sources.find(source => source.name === "realtime-bookings").blockedPlates.length, 1);
  await assert.rejects(readCrmCatalogInput({ ...options, coverage: undefined }, clock), /Independent coverage/);
  await assert.rejects(readCrmCatalogInput({
    ...options, coverage: { ...options.coverage, channels: options.coverage.channels.slice(0, -1) }
  }, clock), /missing or duplicate channels/);
});
