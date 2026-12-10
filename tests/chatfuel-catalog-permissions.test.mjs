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

test("activates the reviewed disabled migration in place and binds subject, issuer and audience", async t => {
  const db = await database(t);
  const [review, activate] = await Promise.all([
    readSql("catalog-activation-review.sql"), readSql("catalog-activate-existing.sql")
  ]);
  await db.exec(access.replace("grant bigcar_catalog_reader to authenticator;", ""));
  const reviewed = (await db.exec(review)).flatMap(result => result.rows).find(row => row.reviewed_definition_sha256);
  assert.equal(reviewed.gateway_enabled, false);
  assert.match(reviewed.definition_for_review, /00000000-0000-0000-0000-000000000000/);
  const before = (await db.query("select 'public.catalog_read_store(text)'::regprocedure::oid as id")).rows[0].id;
  const prepared = activate
    .replace("machine_subject constant uuid := '00000000-0000-0000-0000-000000000000'", `machine_subject constant uuid := '${subject}'`)
    .replace("approved_issuer constant text := ''", "approved_issuer constant text := 'https://catalog.example'")
    .replace("approved_audience constant text := ''", "approved_audience constant text := 'catalog'")
    .replace("reviewed_definition_sha256 constant text := ''", `reviewed_definition_sha256 constant text := '${reviewed.reviewed_definition_sha256}'`);
  await assert.rejects(db.exec(activate), /reviewed activation parameters/);
  await db.exec("rollback;");
  await assert.rejects(db.exec(prepared.replace(reviewed.reviewed_definition_sha256, "0".repeat(64))), /reviewed disabled definition/);
  await db.exec("rollback;");
  await db.exec(prepared);
  const after = (await db.query("select 'public.catalog_read_store(text)'::regprocedure::oid as id")).rows[0].id;
  assert.equal(after, before);
  assert.equal((await db.query("select pg_has_role('authenticator','bigcar_catalog_reader','MEMBER') as enabled")).rows[0].enabled, true);
  await db.exec("set role bigcar_catalog_reader");
  const get = async (iss, aud) => {
    await db.query("select set_config('request.jwt.claims', $1, false)",
      [JSON.stringify({ sub: subject, role: "bigcar_catalog_reader", iss, aud })]);
    return db.query("select public.catalog_read_store('line-reservations.json') as payload");
  };
  await assert.rejects(get("https://other.example", "catalog"), { code: "42501" });
  await assert.rejects(get("https://catalog.example", ["catalog", "other"]), { code: "42501" });
  await assert.rejects(get("https://catalog.example", undefined), { code: "42501" });
  assert.equal((await get("https://catalog.example", ["catalog"])).rows[0].payload, null);
});

test("staged SQL reader is blocked by default write capabilities and exposes only the filtered RPC after explicit enablement", async t => {
  const db = await database(t);
  const [review, stage, postgresReview] = await Promise.all([
    readSql("catalog-activation-review.sql"), readSql("catalog-stage-postgres-reader.sql"),
    readSql("catalog-postgres-review.sql")
  ]);
  await db.exec(access.replace("grant bigcar_catalog_reader to authenticator;", ""));
  const reviewed = (await db.exec(review)).flatMap(result => result.rows).find(row => row.reviewed_definition_sha256);
  const prepared = stage.replace("reviewed_definition_sha256 constant text := ''",
    `reviewed_definition_sha256 constant text := '${reviewed.reviewed_definition_sha256}'`);
  await assert.rejects(db.exec(stage), /reviewed disabled RPC definition digest/);
  await db.exec("rollback");
  await assert.rejects(db.exec(prepared), /extra routine|unexpected database/);
  await db.exec("rollback");

  // Hardening for this disposable fixture only. The migration never revokes PUBLIC privileges.
  await db.exec(`
    do $$ declare routine regprocedure; dbname text := current_database(); begin
      execute format('revoke temporary on database %I from public', dbname);
      for routine in select oid::regprocedure from pg_proc where pronamespace = 'pg_catalog'::regnamespace
        and proname in ('lo_create','lo_creat','lo_from_bytea','lo_put','lo_import','lowrite','lo_unlink','pg_logical_emit_message')
      loop execute format('revoke execute on function %s from public', routine); end loop;
    end $$;
  `);
  await db.exec("create schema fixture; grant usage on schema fixture to public; create table fixture.extra (private_column text); grant select (private_column) on fixture.extra to public;");
  await assert.rejects(db.exec(prepared), /extra relation: fixture.extra/);
  await db.exec("rollback; revoke select (private_column) on fixture.extra from public;");
  const before = (await db.query("select 'public.catalog_read_store(text)'::regprocedure::oid as id")).rows[0].id;
  await db.exec(prepared);
  assert.equal((await db.query("select rolcanlogin from pg_roles where rolname = 'bigcar_catalog_sql_login'")).rows[0].rolcanlogin, false);
  assert.equal((await db.query("select 'public.catalog_read_store(text)'::regprocedure::oid as id")).rows[0].id, before);
  assert.equal((await db.query("select pg_has_role('authenticator','bigcar_catalog_reader','MEMBER') as enabled")).rows[0].enabled, false);
  const candidatePermissions = (await db.exec(postgresReview)).flatMap(result => result.rows);
  assert.ok(candidatePermissions.some(row => row.routine?.endsWith("catalog_read_store(text)") && !row.granted_to_public));
  await db.exec(`
    insert into public.big_car_crm_store (store_key, data)
    values ('line-reservations.json', '{"byPlate":{"r":{"active":true,"plateNormalized":"TEST1","sourceText":"private"}}}');
    alter role bigcar_catalog_sql_login login;
    set session authorization bigcar_catalog_sql_login;
  `);
  const result = await db.query("select public.catalog_read_store('line-reservations.json') as data");
  assert.equal(result.rows[0].data.byPlate.r.plateNormalized, "TEST1");
  assert.doesNotMatch(JSON.stringify(result.rows), /private/);
  await assert.rejects(db.query("select public.catalog_read_store('stock-snapshot.json')"), { code: "42501" });
  await assert.rejects(db.query("select data from public.big_car_crm_store"), { code: "42501" });
  await assert.rejects(db.query("update public.big_car_crm_store set data='{}'"), { code: "42501" });
  await assert.rejects(db.query("create temp table unexpected (id int)"), { code: "42501" });
  await assert.rejects(db.query("set role bigcar_catalog_reader"), { code: "42501" });
  await db.exec("reset session authorization;");
  await db.exec("set session authorization bigcar_catalog_reader;");
  await assert.rejects(db.query("select public.catalog_read_store('line-reservations.json')"), { code: "42501" });
});
