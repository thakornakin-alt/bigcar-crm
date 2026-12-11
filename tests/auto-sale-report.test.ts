import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as XLSX from "xlsx";
import { buildAutoSaleMessage, getAutoSaleDashboard, isAutoSaleRtRowEligible, normalizeAutoSalePlate, parseAutoSaleRtWorkbook, processAutoSalePrices, saveAutoSaleCase, setAutoSaleSystem } from "../lib/auto-sale-report.ts";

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
  assert.match(source, /await pushLineReport\(item\.lineGroupId, message, \[\]\)/);
  assert.doesNotMatch(source, /pushLineText\(item\.lineGroupId/);
});
