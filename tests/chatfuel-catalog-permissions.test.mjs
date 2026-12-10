import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const readSql = name => readFile(new URL(`../supabase/${name}`, import.meta.url), "utf8");
const [schema, access, audit] = await Promise.all(
  ["schema.sql", "catalog-read-access.sql", "catalog-role-audit.sql"].map(readSql)
);
const subject = "a7c41127-e189-4a23-a528-6360fc49391d";
const configuredAccess = access.replace(
  "account_id constant uuid := '00000000-0000-0000-0000-000000000000'",
  `account_id constant uuid := '${subject}'`
);

async function database(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec("create role anon; create role authenticated; create role service_role; create role authenticator;");
  await db.exec(schema);
  return db;
}

async function claims(db, sub, role) {
  await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub, role })]);
}

test("Catalog credential does not inherit ordinary authenticated table, column or routine privileges", async t => {
  const db = await database(t);
  await db.exec(`
    create table public.crm_private (email text);
    insert into public.crm_private values ('fixture');
    grant usage on schema public to authenticated;
    grant select (email) on public.crm_private to authenticated;
    create function public.crm_private_rpc() returns text language sql as $$ select 'fixture'::text $$;
    revoke execute on function public.crm_private_rpc() from public;
    grant execute on function public.crm_private_rpc() to authenticated;
    insert into public.big_car_crm_store (store_key, data)
    values ('line-reservations.json', '{"byPlate":{"r":{"active":true,"plateNormalized":"TEST1","sourceText":"private"}}}'),
           ('unrelated.json', '{"secret":"private"}');
  `);
  await db.exec(configuredAccess);
  const findings = (await db.exec(audit)).flatMap(result => result.rows);
  assert.ok(findings.some(row => row.rolname === "authenticated" && row.object === "public.crm_private"));
  assert.ok(findings.some(row => row.rolname === "authenticated" && row.object.endsWith("crm_private_rpc()")));
  assert.deepEqual(findings.filter(row => row.rolname === "bigcar_catalog_reader").map(row => row.kind), ["routine"]);

  await db.exec("set role authenticated;");
  await claims(db, subject, "authenticated");
  assert.equal((await db.query("select email from public.crm_private")).rows[0].email, "fixture");
  await assert.rejects(db.query("select public.catalog_read_store('line-reservations.json')"), { code: "42501" });
  await db.exec("reset role; set role authenticator; set role bigcar_catalog_reader;");
  await claims(db, subject, "bigcar_catalog_reader");
  const { rows } = await db.query("select public.catalog_read_store('line-reservations.json') as data");
  assert.equal(rows[0].data.byPlate.r.plateNormalized, "TEST1");
  assert.doesNotMatch(JSON.stringify(rows), /sourceText|private/);
  await assert.rejects(db.query("select email from public.crm_private"), { code: "42501" });
  await assert.rejects(db.query("select public.crm_private_rpc()"), { code: "42501" });
  await assert.rejects(db.query("select public.catalog_read_store('unrelated.json')"), { code: "42501" });
  await assert.rejects(db.query("update public.big_car_crm_store set data='{}'"), { code: "42501" });
  await claims(db, "other", "bigcar_catalog_reader");
  await assert.rejects(db.query("select public.catalog_read_store('line-reservations.json')"), { code: "42501" });
});

test("SQL refuses to provision a role that would inherit PUBLIC relation or routine access", async t => {
  const db = await database(t);
  await db.exec("create table public.leaked (name text); grant select (name) on public.leaked to public;");
  await assert.rejects(db.exec(configuredAccess), /extra relation/);
  await db.exec("rollback; revoke select (name) on public.leaked from public;");
  await db.exec("create function public.leaked() returns integer language sql as $$ select 1 $$;");
  await assert.rejects(db.exec(configuredAccess), /extra routine/);
  await db.exec("rollback;");
  const { rows } = await db.query("select rolname from pg_roles where rolname = 'bigcar_catalog_reader'");
  assert.deepEqual(rows, []);
});
