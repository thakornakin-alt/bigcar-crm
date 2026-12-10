-- REVIEW ONLY. Do not apply until the project and effective privileges are approved.
-- This stages a NOLOGIN role with no password and preserves the disabled HTTP path.
begin;

create role bigcar_catalog_sql_login nologin noinherit nosuperuser nobypassrls
  nocreatedb nocreaterole noreplication connection limit 2 password null;
alter role bigcar_catalog_sql_login set default_transaction_read_only = on;
grant usage on schema public to bigcar_catalog_sql_login;

do $stage$
declare
  reviewed_definition_sha256 constant text := '';
  login_role constant text := 'bigcar_catalog_sql_login';
  rpc_owner constant text := 'bigcar_catalog_read_owner';
  rpc_oid oid := to_regprocedure('public.catalog_read_store(text)');
  original text;
  marker constant text := 'if account_id = ''00000000-0000-0000-0000-000000000000''::uuid';
  blocker text;
  temporary_membership boolean;
begin
  if reviewed_definition_sha256 !~ '^[a-f0-9]{64}$' then
    raise exception 'Set the reviewed disabled RPC definition digest';
  end if;
  if rpc_oid is null or not exists (
    select 1 from pg_proc where oid = rpc_oid and prosecdef and provolatile = 's'
      and pg_get_userbyid(proowner) = rpc_owner and 'search_path=""' = any(proconfig)
  ) or pg_has_role('authenticator', 'bigcar_catalog_reader', 'MEMBER')
    or exists (select 1 from pg_roles where rolname = rpc_owner and (rolcanlogin or rolsuper or rolbypassrls))
    or not exists (select 1 from pg_class where oid = to_regclass('public.big_car_crm_store')
      and relrowsecurity and pg_get_userbyid(relowner) <> rpc_owner)
  then raise exception 'The reviewed RPC, owner, RLS or disabled HTTP path has changed'; end if;

  original := pg_get_functiondef(rpc_oid);
  if encode(sha256(convert_to(original, 'UTF8')), 'hex') <> reviewed_definition_sha256
    or (length(original) - length(replace(original, marker, ''))) <> length(marker)
    or position('account_id constant uuid := ''00000000-0000-0000-0000-000000000000'';' in original) = 0
  then raise exception 'Existing RPC must match the reviewed disabled definition'; end if;

  -- A SQL login is not restricted to PostgREST exposed schemas.
  select format('%I.%I', n.nspname, c.relname) into blocker
  from pg_namespace n join pg_class c on c.relnamespace = n.oid
  where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(temp|toast)'
    and has_schema_privilege(login_role, n.oid, 'USAGE')
    and ((c.relkind in ('r','p','v','m','f') and (
      has_table_privilege(login_role,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') or
      has_any_column_privilege(login_role,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
      or (c.relkind = 'S' and has_sequence_privilege(login_role,c.oid,'SELECT,USAGE,UPDATE')))
  limit 1;
  if blocker is not null then raise exception 'Catalog SQL login can reach an extra relation: %', blocker; end if;

  select format('%I.%I', n.nspname, p.proname) into blocker
  from pg_namespace n join pg_proc p on p.pronamespace = n.oid
  where has_schema_privilege(login_role, n.oid, 'USAGE') and p.oid <> rpc_oid
    and (n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(temp|toast)'
      or n.nspname = 'pg_catalog' and p.proname in (
        'lo_create', 'lo_creat', 'lo_from_bytea', 'lo_put', 'lo_import', 'lowrite', 'lo_unlink',
        'pg_logical_emit_message'
      ))
    and has_function_privilege(login_role, p.oid, 'EXECUTE')
  limit 1;
  if blocker is not null then raise exception 'Catalog SQL login can execute an extra routine: %', blocker; end if;

  if exists (select 1 from pg_namespace n where has_schema_privilege(login_role,n.oid,'CREATE'))
    or has_database_privilege(login_role, current_database(), 'CREATE,TEMPORARY')
    or exists (select 1 from pg_database d where d.datallowconn and not d.datistemplate
      and d.datname <> current_database() and has_database_privilege(login_role, d.oid, 'CONNECT'))
  then raise exception 'Catalog SQL login has unexpected database or schema privileges'; end if;

  if exists (select 1 from pg_roles r where r.rolname <> login_role and pg_has_role(login_role, r.oid, 'MEMBER'))
  then raise exception 'Catalog SQL login has unwanted role membership'; end if;

  temporary_membership := not pg_has_role(current_user, rpc_owner, 'USAGE');
  if temporary_membership then execute format('grant %I to %I', rpc_owner, current_user); end if;
  execute replace(original, marker, format(
    'if session_user = %L then null; elsif account_id = ''00000000-0000-0000-0000-000000000000''::uuid',
    login_role
  ));
  grant execute on function public.catalog_read_store(text) to bigcar_catalog_sql_login;
  if temporary_membership then execute format('revoke %I from %I', rpc_owner, current_user); end if;

  if to_regprocedure('public.catalog_read_store(text)')::oid <> rpc_oid
    or pg_has_role('authenticator','bigcar_catalog_reader','MEMBER')
    or pg_has_role('authenticator',login_role,'MEMBER')
    or has_function_privilege('authenticated',rpc_oid,'EXECUTE')
    or has_function_privilege('anon',rpc_oid,'EXECUTE')
  then raise exception 'RPC identity or disabled HTTP permissions changed unexpectedly'; end if;
end;
$stage$;

commit;
