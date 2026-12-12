import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as XLSX from "xlsx";
import { performance } from "node:perf_hooks";
import { buildAutoSaleMessage, getAutoSaleDashboard, isAutoSaleRtRowEligible, isAutoSaleRtRowEligibleForCase, normalizeAutoSalePlate, parseAutoSaleRtWorkbook, processAutoSalePrices, saveAutoSaleCase, setAutoSaleSystem } from "../lib/auto-sale-report.ts";
import { AUTO_SALE_GMAIL_DEFAULT_QUERY } from "../lib/auto-sale-gmail.ts";
import { supabaseStoreAuthHeaders } from "../lib/json-store.ts";

test("Gmail RT query excludes unrelated attachments and Delay 7 Days", () => {
  assert.match(AUTO_SALE_GMAIL_DEFAULT_QUERY, /filename:xlsx/);
  assert.match(AUTO_SALE_GMAIL_DEFAULT_QUERY, /subject:Pricing/);
  assert.match(AUTO_SALE_GMAIL_DEFAULT_QUERY, /-subject:\"Delay 7 Days\"/);
});

test("Supabase opaque secret key is never sent as a bearer JWT", () => {
  assert.deepEqual(supabaseStoreAuthHeaders("sb_secret_preview"), { apikey: "sb_secret_preview" });
  assert.deepEqual(supabaseStoreAuthHeaders("legacy.jwt.value"), {
    apikey: "legacy.jwt.value",
    Authorization: "Bearer legacy.jwt.value"
  });
});

function workbookBuffer() {
  const rows = [
    ["USED CAR PRICING RETAIL CHANNEL"], [], [],
    ["No.", "Location", "ทะเบียน", "สถานะ", "ชื่อผู้ขาย", "ราคาเสนอขายRT"],
    [1, "โกดัง-บางนา", "7กย 4703", "รอขาย", "", 429000],
    [2, "โกดัง-บางนา", "3ขพ 5006", "จอง_Sale", "ฐากร", 379000],
    [3, "Auction", "2ขฌ 1017", "ขายแล้ว", "Auction", 435000],
    [4, "Auction", "2ฒผ 1865", "รอขาย-ลาน", "Auction", 159000]
  ];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), "Used Car Catalog-Retail");
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

test("RT parser matches direct plate/price headers without AI", () => {
  const rows = parseAutoSaleRtWorkbook(workbookBuffer());
  assert.equal(rows.length, 4);
  assert.equal(rows[0].normalizedPlate, "7กย4703".toUpperCase());
  assert.equal(rows[0].price, 429000);
});

test("booked sold and auction preparation rows are excluded", () => {
  const rows = parseAutoSaleRtWorkbook(workbookBuffer());
  assert.deepEqual(rows.filter(isAutoSaleRtRowEligible).map((row) => row.plate), ["7กย 4703"]);
});

test("a booking owned by the prepared salesperson remains eligible but another seller booking does not", () => {
  const owned = { plate: "3ขพ 5006", normalizedPlate: normalizeAutoSalePlate("3ขพ 5006"), price: 379000, status: "จอง_Sale", seller: "ฐากร", location: "บางนา" };
  const other = { ...owned, seller: "ผู้ขายอื่น" };
  assert.equal(isAutoSaleRtRowEligibleForCase(owned, { ownerDisplayName: "บิ๊ก ฐากร" }), true);
  assert.equal(isAutoSaleRtRowEligibleForCase(other, { ownerDisplayName: "บิ๊ก ฐากร" }), false);
});

test("message uses the exact approved seven-line format", () => {
  const message = buildAutoSaleMessage({ id: "C1", customerName: "ลูกค้า ทดสอบ", plate: "7กย 4703", normalizedPlate: normalizeAutoSalePlate("7กย 4703"), paymentType: "ไฟแนนซ์", ownerUserId: "U1", ownerDisplayName: "บิ๊ก ฐากร", lineGroupId: "G1", enabled: true, preventDuplicate: true, createdAt: "", updatedAt: "", revision: 1 }, 429000);
  assert.equal(message, "ช่องทางขาย : Retail ทีมบางนา\nชื่อ-นามสกุล : ลูกค้า ทดสอบ\nทะเบียนรถ :  7กย 4703\nราคามาตรฐาน : 429,000\nราคาขาย :  429,000\nช่องทางชำระเงิน :ไฟแนนซ์\nเซลส์เจ้าของเคส : บิ๊ก ฐากร");
});

test("Test Mode processes multiple cases, records millisecond stages and never requires LINE", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bigcar-auto-sale-"));
  const previousDir = process.env.BIG_CAR_DATA_DIR;
  const previousProvider = process.env.BIG_CAR_STORE_PROVIDER;
  const previousVercel = process.env.VERCEL_ENV;
  process.env.BIG_CAR_DATA_DIR = dir;
  process.env.BIG_CAR_STORE_PROVIDER = "json";
  process.env.VERCEL_ENV = "preview";
  try {
    await saveAutoSaleCase({ customerName: "A", plate: "7กย 4703", paymentType: "ซื้อสด", ownerUserId: "U1", ownerDisplayName: "บิ๊ก ฐากร", lineGroupId: "G1", enabled: true, preventDuplicate: true });
    await saveAutoSaleCase({ customerName: "B", plate: "9กฒ 5931", paymentType: "ไฟแนนซ์", ownerUserId: "U1", ownerDisplayName: "บิ๊ก ฐากร", lineGroupId: "G1", enabled: true, preventDuplicate: true });
    await setAutoSaleSystem({ mode: "test", emergencyStop: false });
    let clock = 1000;
    const result = await processAutoSalePrices({
      rows: [
        { plate: "7กย 4703", normalizedPlate: normalizeAutoSalePlate("7กย 4703"), price: 429000, status: "รอขาย", seller: "", location: "บางนา" },
        { plate: "9กฒ 5931", normalizedPlate: normalizeAutoSalePlate("9กฒ 5931"), price: 529000, status: "รอขาย", seller: "", location: "กาญจนา" }
      ],
      messageId: "MAIL-1", attachment: "latest-rt.xlsx", emailReceivedMs: 900, fileDownloadedMs: 950, parsedMs: 990, now: () => ++clock
    });
    assert.equal(result.results.length, 2);
    assert(result.results.every((item) => item.status === "test_confirmed"));
    assert(result.results.every((item) => item.timings.deliveryConfirmedMs >= item.timings.submittedMs));
    const replay = await processAutoSalePrices({ rows: [{ plate: "7กย 4703", normalizedPlate: normalizeAutoSalePlate("7กย 4703"), price: 429000, status: "รอขาย", seller: "", location: "บางนา" }], messageId: "MAIL-1", attachment: "latest-rt.xlsx", emailReceivedMs: 900, fileDownloadedMs: 950, parsedMs: 990 });
    assert.equal(replay.results.length, 1);
    assert.equal((await getAutoSaleDashboard()).deliveries.length, 2);
  } finally {
    if (previousDir === undefined) delete process.env.BIG_CAR_DATA_DIR; else process.env.BIG_CAR_DATA_DIR = previousDir;
    if (previousProvider === undefined) delete process.env.BIG_CAR_STORE_PROVIDER; else process.env.BIG_CAR_STORE_PROVIDER = previousProvider;
    if (previousVercel === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = previousVercel;
    await rm(dir, { recursive: true, force: true });
  }
});

test("security boundary is fail-closed and Preview cannot activate live sending", async () => {
  const [api, pubsub, core] = await Promise.all([
    readFile(new URL("../app/api/auto-sale-report/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/api/auto-sale-report/pubsub/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/auto-sale-report.ts", import.meta.url), "utf8")
  ]);
  assert.match(api, /requireWritableUser\(\)/);
  assert.match(api, /Admin access required/);
  assert.match(pubsub, /AUTO_SALE_PUBSUB_AUDIENCE/);
  assert.match(pubsub, /AUTO_SALE_PUBSUB_SERVICE_ACCOUNT/);
  assert.match(pubsub, /unauthorized_pubsub/);
  assert.match(core, /process\.env\.VERCEL_ENV === "preview"/);
  assert.match(core, /AUTO_SALE_REPORT_LIVE_ENABLED !== "true"/);
});

test("automatic delivery reuses the existing Sales Report LINE transport", async () => {
  const source = await readFile(join(process.cwd(), "lib", "auto-sale-report.ts"), "utf8");
  assert.match(source, /import \{ pushLineReport \} from "@\/lib\/line"/);
  assert.match(source, /await pushLineReport\(item\.lineGroupId, reservation\.message, \[\]\)/);
  assert.doesNotMatch(source, /pushLineText\(item\.lineGroupId/);
});

test("network retry remains idempotent when optional semantic duplicate prevention is disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bigcar-auto-sale-retry-"));
  const previousDir = process.env.BIG_CAR_DATA_DIR;
  const previousProvider = process.env.BIG_CAR_STORE_PROVIDER;
  process.env.BIG_CAR_DATA_DIR = dir;
  process.env.BIG_CAR_STORE_PROVIDER = "json";
  try {
    await saveAutoSaleCase({ customerName: "Retry", plate: "กก 1001", paymentType: "ซื้อสด", ownerUserId: "U1", ownerDisplayName: "บิ๊ก ฐากร", lineGroupId: "G1", enabled: true, preventDuplicate: false });
    await setAutoSaleSystem({ mode: "test", emergencyStop: false });
    const input = { rows: [{ plate: "กก 1001", normalizedPlate: normalizeAutoSalePlate("กก 1001"), price: 300000, status: "รอขาย", seller: "", location: "บางนา" }], messageId: "RETRY-1", attachment: "rt.xlsx", emailReceivedMs: 1, fileDownloadedMs: 2, parsedMs: 3 };
    const first = await processAutoSalePrices(input);
    const replay = await processAutoSalePrices(input);
    assert.equal(first.results[0].id, replay.results[0].id);
    assert.equal((await getAutoSaleDashboard()).deliveries.length, 1);
  } finally {
    if (previousDir === undefined) delete process.env.BIG_CAR_DATA_DIR; else process.env.BIG_CAR_DATA_DIR = previousDir;
    if (previousProvider === undefined) delete process.env.BIG_CAR_STORE_PROVIDER; else process.env.BIG_CAR_STORE_PROVIDER = previousProvider;
    await rm(dir, { recursive: true, force: true });
  }
});

test("semantic duplicate protection is optional per case but exact event retry is always protected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bigcar-auto-sale-options-"));
  const previousDir = process.env.BIG_CAR_DATA_DIR;
  const previousProvider = process.env.BIG_CAR_STORE_PROVIDER;
  process.env.BIG_CAR_DATA_DIR = dir;
  process.env.BIG_CAR_STORE_PROVIDER = "json";
  try {
    await saveAutoSaleCase({ customerName: "Protected", plate: "กก 2001", paymentType: "ซื้อสด", ownerUserId: "U1", ownerDisplayName: "บิ๊ก ฐากร", lineGroupId: "G1", enabled: true, preventDuplicate: true });
    await saveAutoSaleCase({ customerName: "Optional", plate: "กก 2002", paymentType: "ซื้อสด", ownerUserId: "U1", ownerDisplayName: "บิ๊ก ฐากร", lineGroupId: "G1", enabled: true, preventDuplicate: false });
    await setAutoSaleSystem({ mode: "test", emergencyStop: false });
    const rows = [
      { plate: "กก 2001", normalizedPlate: normalizeAutoSalePlate("กก 2001"), price: 300000, status: "รอขาย", seller: "", location: "บางนา" },
      { plate: "กก 2002", normalizedPlate: normalizeAutoSalePlate("กก 2002"), price: 300000, status: "รอขาย", seller: "", location: "บางนา" }
    ];
    await processAutoSalePrices({ rows, messageId: "EVENT-A", attachment: "a.xlsx", emailReceivedMs: 1, fileDownloadedMs: 2, parsedMs: 3 });
    await processAutoSalePrices({ rows, messageId: "EVENT-B", attachment: "b.xlsx", emailReceivedMs: 4, fileDownloadedMs: 5, parsedMs: 6 });
    const dashboard = await getAutoSaleDashboard();
    assert.equal(dashboard.deliveries.filter((item) => item.caseId === dashboard.cases.find((item) => item.customerName === "Protected")?.id).length, 1);
    assert.equal(dashboard.deliveries.filter((item) => item.caseId === dashboard.cases.find((item) => item.customerName === "Optional")?.id).length, 2);
  } finally {
    if (previousDir === undefined) delete process.env.BIG_CAR_DATA_DIR; else process.env.BIG_CAR_DATA_DIR = previousDir;
    if (previousProvider === undefined) delete process.env.BIG_CAR_STORE_PROVIDER; else process.env.BIG_CAR_STORE_PROVIDER = previousProvider;
    await rm(dir, { recursive: true, force: true });
  }
});

test("maximum price guard can be enabled or omitted per case", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bigcar-auto-sale-price-"));
  const previousDir = process.env.BIG_CAR_DATA_DIR;
  const previousProvider = process.env.BIG_CAR_STORE_PROVIDER;
  process.env.BIG_CAR_DATA_DIR = dir;
  process.env.BIG_CAR_STORE_PROVIDER = "json";
  try {
    await saveAutoSaleCase({ customerName: "Limited", plate: "กก 3001", paymentType: "ซื้อสด", ownerUserId: "U1", ownerDisplayName: "บิ๊ก ฐากร", lineGroupId: "G1", enabled: true, maxPrice: 299999, preventDuplicate: true });
    await saveAutoSaleCase({ customerName: "Unlimited", plate: "กก 3002", paymentType: "ซื้อสด", ownerUserId: "U1", ownerDisplayName: "บิ๊ก ฐากร", lineGroupId: "G1", enabled: true, preventDuplicate: true });
    await setAutoSaleSystem({ mode: "test", emergencyStop: false });
    const result = await processAutoSalePrices({ rows: [
      { plate: "กก 3001", normalizedPlate: normalizeAutoSalePlate("กก 3001"), price: 300000, status: "รอขาย", seller: "", location: "บางนา" },
      { plate: "กก 3002", normalizedPlate: normalizeAutoSalePlate("กก 3002"), price: 300000, status: "รอขาย", seller: "", location: "บางนา" }
    ], messageId: "PRICE-A", attachment: "rt.xlsx", emailReceivedMs: 1, fileDownloadedMs: 2, parsedMs: 3 });
    assert.equal(result.results.find((item) => item.message.includes("Limited"))?.errorCode, "price_over_limit");
    assert.equal(result.results.find((item) => item.message.includes("Unlimited"))?.status, "test_confirmed");
  } finally {
    if (previousDir === undefined) delete process.env.BIG_CAR_DATA_DIR; else process.env.BIG_CAR_DATA_DIR = previousDir;
    if (previousProvider === undefined) delete process.env.BIG_CAR_STORE_PROVIDER; else process.env.BIG_CAR_STORE_PROVIDER = previousProvider;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Test Mode batch processing handles 1, 10, 50 and 100 matched cases", async () => {
  const previousDir = process.env.BIG_CAR_DATA_DIR;
  const previousProvider = process.env.BIG_CAR_STORE_PROVIDER;
  const measurements: Array<{ cases: number; milliseconds: number }> = [];
  try {
    for (const count of [1, 10, 50, 100]) {
      const dir = await mkdtemp(join(tmpdir(), `bigcar-auto-sale-load-${count}-`));
      process.env.BIG_CAR_DATA_DIR = dir;
      process.env.BIG_CAR_STORE_PROVIDER = "json";
      try {
        const rows = [];
        for (let index = 1; index <= count; index += 1) {
          const plate = `QA${count}-${index}`;
          await saveAutoSaleCase({ customerName: `Load ${index}`, plate, paymentType: index % 2 ? "ซื้อสด" : "ไฟแนนซ์", ownerUserId: "U1", ownerDisplayName: "บิ๊ก ฐากร", lineGroupId: "G1", enabled: true, preventDuplicate: false });
          rows.push({ plate, normalizedPlate: normalizeAutoSalePlate(plate), price: 300000 + index, status: "รอขาย", seller: "", location: "บางนา" });
        }
        await setAutoSaleSystem({ mode: "test", emergencyStop: false });
        const started = performance.now();
        const result = await processAutoSalePrices({ rows, messageId: `LOAD-${count}`, attachment: "rt.xlsx", emailReceivedMs: 1, fileDownloadedMs: 2, parsedMs: 3 });
        measurements.push({ cases: count, milliseconds: Number((performance.now() - started).toFixed(2)) });
        assert.equal(result.results.length, count);
        assert(result.results.every((item) => item.status === "test_confirmed"));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    console.log(`AUTO_SALE_LOAD ${JSON.stringify(measurements)}`);
  } finally {
    if (previousDir === undefined) delete process.env.BIG_CAR_DATA_DIR; else process.env.BIG_CAR_DATA_DIR = previousDir;
    if (previousProvider === undefined) delete process.env.BIG_CAR_STORE_PROVIDER; else process.env.BIG_CAR_STORE_PROVIDER = previousProvider;
  }
});
