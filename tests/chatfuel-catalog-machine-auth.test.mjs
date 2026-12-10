import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGoogleReadCredential, createMachineCredential } from "../scripts/chatfuel-catalog-machine-auth.mjs";
import { loadCrmDryRunInput } from "../scripts/chatfuel-catalog-crm-runtime.mjs";
import { summarizeCatalogPlan } from "../scripts/chatfuel-catalog-preview.mjs";

const subject = "a7c41127-e189-4a23-a528-6360fc49391d";
const issuer = "https://catalog-issuer.example";
const config = {
  issuer, tokenEndpoint: `${issuer}/oauth/token`, subject, audience: "catalog-preview",
  clientID: "fixture-client", clientSecret: "fixture-credential", scope: "catalog:read"
};
const response = json => ({ ok: true, json: async () => json });
const jsonSegment = value => Buffer.from(JSON.stringify(value)).toString("base64url");
function fixtureJwt(now, override = {}) {
  const second = Math.floor(now / 1000);
  return [
    jsonSegment({ alg: "ES256", kid: "fixture-key" }),
    jsonSegment({ iss: issuer, sub: subject, aud: config.audience, role: "bigcar_catalog_reader",
      iat: second, exp: second + 300, ...override }),
    "fixtureSignature"
  ].join(".");
}

test("coalesces machine token exchanges and renews instead of serving expired credentials", async () => {
  let now = 1_800_000_000_000;
  let calls = 0;
  const get = createMachineCredential(config, {
    now: () => now,
    fetchImpl: async (url, request) => {
      assert.equal(url.href, config.tokenEndpoint);
      assert.equal(request.redirect, "error");
      assert.equal(request.body.get("grant_type"), "client_credentials");
      calls++;
      return response({ access_token: fixtureJwt(now), token_type: "Bearer" });
    }
  });
  const [first, parallel] = await Promise.all([get(), get()]);
  assert.equal(first, parallel);
  now += 250_000;
  assert.equal(await get(), first);
  now += 25_000;
  assert.notEqual(await get(), first);
  assert.equal(calls, 2);
});

test("rejects unexpected identity, role, audience, scope and long-lived tokens without leaking raw errors", async () => {
  const now = 1_800_000_000_000;
  for (const claims of [
    { sub: "wrong" }, { iss: "https://other.example" }, { role: "service_role" },
    { iss: "https://oidc.vercel.com/team", sub: "owner:team:project:bigcar-crm:environment:preview", role: undefined },
    { aud: ["catalog-preview", "another-client"] }, { exp: now / 1000 + 3600 }
  ]) {
    const get = createMachineCredential(config, {
      now: () => now, fetchImpl: async () => response({ access_token: fixtureJwt(now, claims), token_type: "Bearer" })
    });
    await assert.rejects(get, /reviewed claims/);
  }
  assert.throws(() => createMachineCredential({ ...config, tokenEndpoint: "https://other.example" }), /approved/);
  const google = createGoogleReadCredential({
    clientID: "fixture", clientSecret: "fixture", refreshToken: "internal",
    scope: "https://www.googleapis.com/auth/spreadsheets.readonly"
  }, { fetchImpl: async () => response({ token_type: "Bearer", access_token: "fixture", expires_in: 3600,
    scope: "https://www.googleapis.com/auth/spreadsheets" }) });
  await assert.rejects(google, /read-only scope/);
});

test("scheduled mode uses REST or scoped PostgreSQL and only produces a proposed Catalog plan", async t => {
  const now = Date.parse("2026-12-11T03:00:00Z");
  const at = new Date(now).toISOString();
  const names = ["line", "crm-bookings", "crm-sales", "realtime-bookings", "legacy-realtime"];
  const coverage = {
    inventoryReference: "fixture inventory", inventoryReviewedAt: at,
    inventoryValidUntil: new Date(now + 3600_000).toISOString(),
    channels: names.map(name => ({
      name, checkedAt: at, reference: "fixture authoritative audit", method: "authoritative-reconciliation",
      state: name === "legacy-realtime" ? "inactive" : "active", blockedPlates: name === "line" ? ["TEST2"] : []
    }))
  };
  const env = {
    CATALOG_SUPABASE_PROJECT_REF: "ufwmwkqnsvxpftfrdise", CATALOG_SUPABASE_ORIGIN: "https://ufwmwkqnsvxpftfrdise.supabase.co",
    CATALOG_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_fixture", CATALOG_SHEETS_ID: "fixture",
    CATALOG_SHEETS_CLIENT_ID: "fixture", CATALOG_SHEETS_CLIENT_SECRET: "fixture", CATALOG_SHEETS_REFRESH_TOKEN: "fixture",
    CATALOG_OIDC_ISSUER: issuer, CATALOG_OIDC_TOKEN_ENDPOINT: config.tokenEndpoint,
    CATALOG_OIDC_CLIENT_ID: config.clientID, CATALOG_OIDC_CLIENT_SECRET: config.clientSecret,
    CATALOG_OIDC_SUBJECT: subject, CATALOG_OIDC_AUDIENCE: config.audience, CATALOG_OIDC_SCOPE: config.scope,
    CATALOG_CHANNEL_COVERAGE_URL: "https://evidence.example/coverage", CATALOG_CHANNEL_COVERAGE_READ_TOKEN: "fixture",
    CATALOG_EXTRA_CHANNELS: "[]"
  };
  const stock = [
    ["Plate", ["TEST1", "TEST2"]], ["Brand", ["Toyota", "Toyota"]], ["Model", ["Altis", "Altis"]],
    ["ปีจดทะเบียน", ["2022", "2022"]], ["Color", ["ดำ", "ดำ"]], ["Status", ["รอขาย", "รอขาย"]],
    ["Gear", ["AT", "AT"]], ["Mileage", ["12000", "12000"]], ["PdiNote", ["0", "0"]],
    ["ParkingLocation", ["สาขาทดสอบ", "สาขาทดสอบ"]], ["ImportedAt", [at, at]], ["ราคาเสนอขายRT", ["450000", "450000"]]
  ];
  let machineCalls = 0;
  let evidenceCalls = 0;
  const fetchImpl = async (target, request) => {
    const url = new URL(target);
    if (url.hostname === "catalog-issuer.example") {
      machineCalls++;
      return response({ access_token: fixtureJwt(now), token_type: "Bearer" });
    }
    if (url.hostname === "oauth2.googleapis.com") return response({
      access_token: "fixture", token_type: "Bearer", expires_in: 3600,
      scope: "https://www.googleapis.com/auth/spreadsheets.readonly"
    });
    assert.equal(request.method, "GET");
    if (url.hostname === "evidence.example") {
      evidenceCalls++;
      if (url.pathname === "/coverage") return response(coverage);
      const channel = coverage.channels.find(entry => `/${entry.name}` === url.pathname);
      return response({ checkedAt: channel.checkedAt, blockedPlates: channel.blockedPlates });
    }
    if (url.hostname === "sheets.googleapis.com") {
      const stockSheet = url.href.includes("StockInventory");
      if (!url.pathname.includes("batchGet")) return response({ values: [
        stockSheet ? stock.map(column => column[0]) : ["Plate", "Status"]
      ] });
      return response({ valueRanges: stockSheet ? stock.map(column => ({ values: [column[1]] })) : [{}, {}] });
    }
    assert.equal(url.hostname, "ufwmwkqnsvxpftfrdise.supabase.co");
    return response({
      "line-reservations.json": { storeUpdatedAt: at, byPlate: { TEST2: { active: true, plateNormalized: "TEST2" } } },
      "realtime-booking-v2.json": { storeUpdatedAt: at, queue: [] },
      "booking-delivery.json": { records: [] }
    }[url.searchParams.get("requested_key")]);
  };
  const input = await loadCrmDryRunInput(env, { scheduled: true, fetchImpl, now: () => now });
  const plan = summarizeCatalogPlan({ ...input, identitySecret: "fixture-stock-identity-key-over-32" }, "fixture", [], now);
  assert.equal(plan.totalEligible, 1);
  assert.deepEqual(plan.counts, { create: 1, update: 0, withdraw: 0 });
  assert.equal(machineCalls, 1);
  assert.equal(evidenceCalls, 1);
  await assert.rejects(loadCrmDryRunInput({ ...env, CATALOG_CHANNEL_COVERAGE_URL: undefined }, {
    scheduled: true, fetchImpl, now: () => now
  }));
  const directInventory = {
    ...coverage,
    channels: coverage.channels.map(channel => ({
      name: channel.name, state: channel.state, reference: channel.reference,
      ...(channel.state === "inactive" ? { checkedAt: channel.checkedAt } : {
        evidenceUrl: `https://evidence.example/${channel.name}`, tokenSetting: "CATALOG_EVIDENCE_FIXTURE_TOKEN"
      })
    }))
  };
  const directInput = await loadCrmDryRunInput({
    ...env, CATALOG_CHANNEL_COVERAGE_URL: undefined,
    CATALOG_CHANNEL_INVENTORY: JSON.stringify(directInventory), CATALOG_EVIDENCE_FIXTURE_TOKEN: "fixture"
  }, { scheduled: true, fetchImpl, now: () => now });
  assert.deepEqual(directInput.sources, input.sources);
  assert.equal(evidenceCalls, 5);

  const directory = await mkdtemp(join(tmpdir(), "catalog-pg-fixture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ca = join(directory, "ca.pem");
  await writeFile(ca, "-----BEGIN CERTIFICATE-----\nfixture");
  let postgresReads = 0;
  let closed = false;
  class Pool {
    constructor(options) { assert.equal(options.ssl.rejectUnauthorized, true); }
    on() {}
    async connect() {
      return {
        async query(query) {
          if (typeof query === "string") return;
          postgresReads++;
          const payload = {
            "line-reservations.json": { storeUpdatedAt: at, byPlate: { TEST2: { active: true, plateNormalized: "TEST2" } } },
            "realtime-booking-v2.json": { storeUpdatedAt: at, queue: [] },
            "booking-delivery.json": { records: [] }
          }[query.values[0]];
          return { rows: [{ payload }] };
        },
        release() {}
      };
    }
    async end() { closed = true; }
  }
  const sqlInput = await loadCrmDryRunInput({
    ...env, CATALOG_STORE_TRANSPORT: "postgresql",
    CATALOG_OIDC_TOKEN_ENDPOINT: undefined, CATALOG_SUPABASE_ORIGIN: undefined,
    CATALOG_SUPABASE_PUBLISHABLE_KEY: undefined,
    CATALOG_PG_HOST: "aws-0-example-1.pooler.supabase.com", CATALOG_PG_PASSWORD: "fixture",
    CATALOG_PG_CA_FILE: ca
  }, {
    scheduled: true, Pool, now: () => now,
    fetchImpl: (url, request) => {
      assert.notEqual(new URL(url).hostname, "ufwmwkqnsvxpftfrdise.supabase.co");
      assert.notEqual(new URL(url).hostname, "catalog-issuer.example");
      return fetchImpl(url, request);
    }
  });
  assert.equal(postgresReads, 3);
  assert.equal(closed, true);
  assert.deepEqual(sqlInput.sources, input.sources);
});
