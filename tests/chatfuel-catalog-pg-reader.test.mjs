import assert from "node:assert/strict";
import test from "node:test";
import { createPgCatalogReader } from "../scripts/chatfuel-catalog-pg-reader.mjs";

const project = "ufwmwkqnsvxpftfrdise";
const config = {
  project, host: "aws-0-example-1.pooler.supabase.com", port: 5432,
  password: "fixture", ca: "-----BEGIN CERTIFICATE-----\nfixture"
};

function mockPool({ fail = false } = {}) {
  const seen = {};
  const queries = [];
  class Pool {
    constructor(options) { seen.options = options; }
    on() {}
    async connect() {
      return {
        async query(query) {
          queries.push(query);
          if (typeof query === "object") {
            if (fail) throw new Error("private connection diagnostics");
            return { rows: [{ payload: { byPlate: {} } }] };
          }
        },
        release(discard) { seen.discard = discard; }
      };
    }
    async end() { seen.closed = true; }
  }
  return { Pool, queries, seen };
}

test("shared Supavisor uses the dedicated role and verified TLS in session and transaction modes", async () => {
  for (const port of [5432, 6543]) {
    const { Pool, queries, seen } = mockPool();
    const reader = createPgCatalogReader({ ...config, port }, { Pool });
    await assert.rejects(reader.readStore("unrelated.json"), /outside the reader scope/);
    assert.deepEqual(queries, []);
    assert.deepEqual(await reader.readStore("line-reservations.json"), { byPlate: {} });
    assert.equal(seen.options.user, `bigcar_catalog_sql_login.${project}`);
    assert.equal(seen.options.ssl.rejectUnauthorized, true);
    assert.equal(seen.options.ssl.servername, config.host);
    assert.equal(seen.options.max, 1);
    assert.deepEqual(queries, ["BEGIN READ ONLY", "SET LOCAL statement_timeout = '8s'",
      { text: "SELECT public.catalog_read_store($1::text) AS payload", values: ["line-reservations.json"] }, "COMMIT"]);
    assert.equal(seen.discard, false);
    await reader.close();
    assert.equal(seen.closed, true);
  }
});

test("SQL failures roll back, discard the connection and suppress diagnostics", async () => {
  const { Pool, queries, seen } = mockPool({ fail: true });
  const reader = createPgCatalogReader({ ...config, host: `db.${project}.supabase.co` }, { Pool });
  assert.equal(seen.options.user, "bigcar_catalog_sql_login");
  await assert.rejects(reader.readStore("booking-delivery.json"),
    error => error.message.includes("could not be read") && !error.message.includes("private"));
  assert.equal(queries.at(-1), "ROLLBACK");
  assert.equal(seen.discard, true);
  await reader.close();
  assert.throws(() => createPgCatalogReader({ ...config, host: "pooler.supabase.com.fake.example" }, { Pool }), /approved/);
  assert.throws(() => createPgCatalogReader({ ...config, host: "db.different.supabase.co" }, { Pool }), /approved/);
  assert.throws(() => createPgCatalogReader({ ...config, ca: "" }, { Pool }), /TLS/);
});
