import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { plan } from "../scripts/chatfuel-catalog-dry-run.mjs";
import { buildStockPackage } from "../scripts/chatfuel-catalog-export.mjs";
import { planCatalogChanges, syncCatalog } from "../scripts/chatfuel-catalog-preview.mjs";

const now = Date.now();
const marker = { version: "fixture", updatedAt: new Date(now).toISOString() };
const base = {
  status: "รอขาย", brand: "Toyota", model: "Yaris", year: "2022",
  parkingLocation: "Internal location", mileage: 24000, salePrice: 999999,
  "ราคาเสนอขายRT": "399,000", pdiNote: "-", customerPhone: "private phone"
};
const snapshot = (...vehicles) => ({
  ...marker, total: vehicles.length, vehicles
});
const reservations = { byPlate: { one: { active: true, plateNormalized: "กข3" } } };
const identity = "fixture-identity-secret-only-for-tests";

test("dry run filters sales, auction and LINE reservations while retaining cars with PDI notes", () => {
  const input = snapshot(
    { ...base, plate: "กข 1" },
    { ...base, plate: "กข 2", status: "ขายแล้ว" },
    { ...base, plate: "กข 3 กทม." },
    { ...base, plate: "กข 4", status: "เตรียมส่งประมูล" },
    { ...base, plate: "กข 5", pdiNote: "condition note" }
  );
  const result = plan(input, marker, reservations, now);
  assert.equal(result.totalEligible, 2);
  assert.equal(result.products[0].priceTHB, 399000);
  assert.deepEqual(result.excluded, {
    status: 2, reserved: 1, duplicateOrMissingPlate: 0, incomplete: 0
  });
  assert.equal(result.products[1].conditionReviewPending, true);
  assert.doesNotMatch(JSON.stringify(result.products), /condition note/);
  assert.throws(() => plan(input, marker, reservations, now + 49 * 3600000));
  assert.throws(() => plan(input, { ...marker, version: "different" }, reservations, now));
});

test("dry-run command reads three snapshot files without writing to them", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bigcar-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inputs = [snapshot({ ...base, plate: "กข 1" }), marker, reservations];
  const paths = await Promise.all(inputs.map(async (input, index) => {
    const path = join(directory, `${index}.json`);
    await writeFile(path, JSON.stringify(input));
    return path;
  }));
  const output = execFileSync(process.execPath, ["scripts/chatfuel-catalog-dry-run.mjs", ...paths], {
    encoding: "utf8"
  });
  const result = JSON.parse(output);
  assert.equal(result.totalEligible, 1);
  assert.equal(result.mode, "line-only-inspection");
  assert.equal(result.coverageVerified, false);
  const after = await Promise.all(paths.map(async path => JSON.parse(await readFile(path, "utf8"))));
  assert.deepEqual(after, inputs);
});


const sources = ["line", "crm-bookings", "realtime-bookings", "crm-sales", "branch-orders"]
  .map(name => ({ name, capturedAt: marker.updatedAt, complete: true, blockedPlates: [] }));

function coverageFor(feeds) {
  return {
    inventoryReference: "fixture inventory", inventoryReviewedAt: marker.updatedAt,
    inventoryValidUntil: new Date(now + 3600000).toISOString(),
    channels: [
      ...feeds.map(({ name, blockedPlates }) => ({
        name, state: "active", blockedPlates, method: "authoritative-reconciliation",
        reference: "fixture independent log", checkedAt: marker.updatedAt
      })),
      ...(!feeds.some(feed => feed.name === "legacy-realtime") ? [{
        name: "legacy-realtime", state: "inactive", method: "authoritative-reconciliation",
        reference: "fixture legacy audit", checkedAt: marker.updatedAt
      }] : [])
    ]
  };
}

function inputFor(...vehicles) {
  return {
    stock: snapshot(...vehicles), marker, sources, expectedSources: ["branch-orders"],
    identitySecret: identity, coverage: coverageFor(sources)
  };
}

function catalogService() {
  const unrelated = { __typename: "GoodsProduct", id: "unrelated", title: "Other [BC-000000000000000000000000-000000000000000000000000]" };
  const goods = new Map([[unrelated.id, unrelated]]);
  const mutations = [];
  let failAfterMutation;
  let failRead = false;
  const credentials = {
    botID: "mock-bot", token: "mock-token",
    fetchImpl: async (url, request) => {
      assert.equal(url, "https://panel.chatfuel.com/graphql");
      assert.doesNotMatch(request.body, /private phone|internal note|mock-token|999999/);
      const { query, variables } = JSON.parse(request.body);
      assert.equal(variables.botID, "mock-bot");
      if (query.includes("query ReadCatalog")) {
        if (failRead) throw new Error("mock-token");
        return { ok: true, json: async () => ({
          data: { bot: { id: variables.botID, goodsCatalog: [...goods.values()] } }
        }) };
      }

      const field = query.match(/goodsProduct(Create|Update|Delete)/)[0];
      mutations.push(field);
      const { itemID, product } = variables;
      const id = itemID || String(mutations.length);
      goods.set(id, { ...product, __typename: "GoodsProduct", id, images: product.images.map(image => ({ id: image })) });
      if (field === failAfterMutation) throw new Error("mock-token");
      return { ok: true, json: async () => ({ data: { [field]: { id } } }) };
    }
  };
  return { credentials, goods, mutations, failAfter: field => { failAfterMutation = field; }, failQuery: () => { failRead = true; } };
}

const clock = () => now;
const invalidToken = error => !error.message.includes("mock-token") && /Verify the Catalog state/.test(error.message);

test("reads and plans before applying; creates, updates RT and withdraws only owned products", async () => {
  const service = catalogService();
  const cars = [1, 2, 3, 4].map(number => ({ ...base, plate: "กข " + number }));
  const initial = inputFor(...cars.slice(1));
  const initialPlan = await syncCatalog(initial, service.credentials, { clock });
  assert.deepEqual(initialPlan.counts, { create: 3, update: 0, withdraw: 0 });
  assert.deepEqual(service.mutations, []);
  await syncCatalog(initial, service.credentials, { clock, approvedFingerprint: initialPlan.fingerprint });

  const existing = service.goods.get("1");
  assert.match(existing.description, /ทะเบียน กข 2.*สถานที่จอด Internal location/);
  existing.images = [{ id: "photo" }];
  service.goods.get("2").images = [{ id: "paused-photo" }];
  const revised = inputFor(
    cars[0], { ...cars[1], "ราคาเสนอขายRT": "410,000" },
    cars[2], { ...cars[3], status: "ขายแล้ว" }
  );
  revised.sources = sources.map(source => source.name === "branch-orders"
    ? { ...source, blockedPlates: ["กข 3 กทม."] } : source);
  revised.coverage = coverageFor(revised.sources);
  const pending = await syncCatalog(revised, service.credentials, { clock });
  assert.deepEqual(pending.counts, { create: 1, update: 1, withdraw: 2 });
  await assert.rejects(syncCatalog(revised, service.credentials, {
    clock, approvedFingerprint: initialPlan.fingerprint
  }), /plan changed/);
  assert.equal(service.mutations.length, 3);

  await syncCatalog(revised, service.credentials, { clock, approvedFingerprint: pending.fingerprint });
  assert.equal(service.goods.get("1").price.amount, "410000");
  assert.deepEqual(service.goods.get("1").images, [{ id: "photo" }]);
  assert.equal(service.goods.has("unrelated"), true);
  assert.equal([...service.goods.values()].filter(item => item.isAvailable === false).length, 2);
  assert.deepEqual(service.goods.get("2").images, [{ id: "paused-photo" }]);
  assert.equal(service.goods.get("2").price.amount, "399000");
  assert.ok(service.mutations.every(field => field !== "goodsProductDelete"));
  assert.deepEqual((await syncCatalog(revised, service.credentials, { clock })).counts, {
    create: 0, update: 0, withdraw: 0
  });
});

test("refuses missing RT, stale stock and incomplete or expired channel data", async () => {
  const service = catalogService();
  const input = inputFor({ ...base, plate: "กข 1" });
  assert.throws(() => planCatalogChanges(snapshot({ plate: "กข 1", status: "รอขาย", salePrice: 399000 }),
    marker, reservations, new Map(), identity, now), /RT price/);
  const oldTime = new Date(now - 49 * 3600000).toISOString();
  await assert.rejects(syncCatalog({ ...input, marker: { ...marker, updatedAt: oldTime } },
    service.credentials, { clock }), /stale/);
  await assert.rejects(syncCatalog({ ...input, sources: sources.slice(1) }, service.credentials, { clock }), /channels/);
  await assert.rejects(syncCatalog({ ...input, sources: sources.map(source => ({
    ...source, capturedAt: oldTime
  })) }, service.credentials, { clock }), /stale/);
  assert.deepEqual(service.mutations, []);
});

test("outages stop the batch and an ambiguous create is recognized on retry", async () => {
  const service = catalogService();
  const input = inputFor({ ...base, plate: "กข 1" }, { ...base, plate: "กข 2" });
  const first = await syncCatalog(input, service.credentials, { clock });
  service.failAfter("goodsProductCreate");
  await assert.rejects(syncCatalog(input, service.credentials, {
    clock, approvedFingerprint: first.fingerprint
  }), invalidToken);
  assert.equal(service.mutations.length, 1);
  service.failAfter(undefined);
  const retry = await syncCatalog(input, service.credentials, { clock });
  assert.deepEqual(retry.counts, { create: 1, update: 0, withdraw: 0 });
  await syncCatalog(input, service.credentials, { clock, approvedFingerprint: retry.fingerprint });
  assert.deepEqual((await syncCatalog(input, service.credentials, { clock })).counts, {
    create: 0, update: 0, withdraw: 0
  });
  service.failQuery();
  await assert.rejects(syncCatalog(input, service.credentials, { clock }), invalidToken);
  assert.equal(service.mutations.length, 2);
});

test("checks yard expiration again before any approved Catalog mutation", async () => {
  const service = catalogService();
  const input = inputFor({
    ...base, plate: "YARD1", status: "รอขาย-ลาน", saleApproved: true,
    yardApprovalExpiresAt: new Date(now + 1000).toISOString()
  });
  const dryRun = await syncCatalog(input, service.credentials, { clock });
  assert.equal(dryRun.counts.create, 1);
  let checks = 0;
  await assert.rejects(syncCatalog(input, service.credentials, {
    clock: () => checks++ === 0 ? now : now + 1000, approvedFingerprint: dryRun.fingerprint
  }), /Yard approval expired/);
  assert.deepEqual(service.mutations, []);
});

test("blocks mismatched or stale independent coverage even with fresh populated booking stores", async () => {
  const service = catalogService();
  const input = inputFor({ ...base, plate: "กข 1" });
  input.sources = sources.map(source => source.name === "line" ? { ...source, blockedPlates: ["กข 1"] } : source);
  await assert.rejects(syncCatalog(input, service.credentials, { clock }), /differs from independent/);
  input.coverage = coverageFor(input.sources);
  input.coverage.channels[0].checkedAt = new Date(now - 16 * 60_000).toISOString();
  await assert.rejects(syncCatalog(input, service.credentials, { clock }), /lacks verified independent coverage/);
  input.coverage = coverageFor(input.sources);
  input.coverage.channels.at(-1).state = "active";
  await assert.rejects(syncCatalog(input, service.credentials, { clock }), /lacks verified independent coverage/);
  assert.deepEqual(service.mutations, []);
});

test("allows verified empty LINE and excludes a reservation independently reconciled in active Legacy", async () => {
  const service = catalogService();
  const input = inputFor({ ...base, plate: "กข 1" }, { ...base, plate: "กข 2" });
  input.expectedSources = ["branch-orders", "legacy-realtime"];
  input.sources = [...sources, {
    name: "legacy-realtime", capturedAt: marker.updatedAt, complete: true, blockedPlates: ["กข 1"]
  }];
  input.coverage = coverageFor(input.sources);
  const result = await syncCatalog(input, service.credentials, { clock });
  assert.equal(result.totalEligible, 1);
  assert.deepEqual(result.blockedByFeed, { "legacy-realtime": 1 });
  delete input.coverage.inventoryValidUntil;
  await assert.rejects(syncCatalog(input, service.credentials, { clock }), /Independent coverage/);
});

test("read-only plan command returns just counts and a fingerprint for a local export", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bigcar-catalog-plan-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "stock-package.json");
  const input = inputFor({ ...base, plate: "กข 1" });
  delete input.identitySecret;
  await writeFile(path, "\uFEFF" + JSON.stringify(input));
  const output = execFileSync(process.execPath, ["scripts/chatfuel-catalog-plan.mjs", path], {
    input: JSON.stringify({ catalog: [], botID: "mock-bot", identitySecret: identity }),
    encoding: "utf8"
  });
  assert.doesNotMatch(output, /กข|399000|mock-bot|fixture-identity|Toyota/);
  assert.deepEqual(JSON.parse(output).counts, { create: 1, update: 0, withdraw: 0 });
});

test("packages internal PDI separately from booking text and rejects a missing or stale feed", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bigcar-stock-export-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const line = { ...sources[0], byPlate: { one: { active: true, plateNormalized: "กข 6", sourceText: "private text" } } };
  const files = {
    "stock-snapshot": snapshot({ ...base, plate: "กข 1", pdiNote: "private text" }),
    "stock-snapshot-version": { ...marker, sourceName: "private name" },
    channels: {
      expectedSources: ["branch-orders"],
      coverage: coverageFor(sources.map(source => source.name === "line" ? { ...source, blockedPlates: ["กข 6"] } : source))
    },
    "line-reservations": line,
    ...Object.fromEntries(sources.filter(source => source.name !== "line").map(source => [source.name, source]))
  };
  delete files["branch-orders"];
  const save = (name, data) => writeFile(join(directory, `${name}.json`), JSON.stringify(data));
  await Promise.all(Object.entries(files).map(([name, data]) => save(name, data)));
  await assert.rejects(buildStockPackage(directory, clock), /ENOENT/);
  const branch = sources.find(source => source.name === "branch-orders");
  await save("branch-orders", { ...branch, capturedAt: new Date(now - 16 * 60_000).toISOString() });
  await assert.rejects(buildStockPackage(directory, clock), /stale/);
  await save("branch-orders", branch);
  const output = await buildStockPackage(directory, clock);
  assert.doesNotMatch(JSON.stringify(output.sources), /private|999999/);
  assert.equal(output.stock.vehicles[0].pdiNote, "private text");
  assert.deepEqual(output.sources.find(source => source.name === "line").blockedPlates, ["กข 6"]);
  assert.deepEqual(JSON.parse(await readFile(join(directory, "line-reservations.json"), "utf8")), line);
});
