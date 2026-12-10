-- REVIEW ONLY until the owner confirms the project, issuer and preflight.
-- This updates the existing RPC in place. It creates no role, policy or RPC identity.
begin;

do $activation$
declare
  machine_subject constant uuid := '00000000-0000-0000-0000-000000000000';
  approved_issuer constant text := '';
  approved_audience constant text := '';
  reviewed_definition_sha256 constant text := '';
  exposed_schemas constant text[] := array['public', 'storage', 'realtime', 'graphql_public'];
  reader constant text := 'bigcar_catalog_reader';
  owner_role constant text := 'bigcar_catalog_read_owner';
  rpc_oid oid := to_regprocedure('public.catalog_read_store(text)');
  original text;
  bound_definition text;
  original_declaration constant text := 'account_id constant uuid := ''00000000-0000-0000-0000-000000000000'';';
  original_role_check constant text := 'or claims->>''role'' is distinct from ''bigcar_catalog_reader'' then';
  temporary_membership boolean;
begin
  if machine_subject = '00000000-0000-0000-0000-000000000000'::uuid
    or approved_issuer !~ '^https://[^/[:space:]]+'
    or length(btrim(approved_audience)) = 0 or reviewed_definition_sha256 !~ '^[a-f0-9]{64}$' then
    raise exception 'Set only the reviewed activation parameters';
  end if;
  if rpc_oid is null or not exists (
    select 1 from pg_proc where oid = rpc_oid and prosecdef and provolatile = 's'
      and pg_get_userbyid(proowner) = owner_role and 'search_path=""' = any(proconfig)
  ) then raise exception 'The reviewed disabled RPC is not installed'; end if;
  if pg_has_role('authenticator', reader, 'MEMBER')
    or pg_has_role(reader, owner_role, 'MEMBER') or pg_has_role(reader, 'authenticated', 'MEMBER')
    or pg_has_role(reader, 'anon', 'MEMBER') or pg_has_role(reader, 'service_role', 'MEMBER')
    or not has_function_privilege(reader, rpc_oid, 'EXECUTE')
    or exists (select 1 from pg_roles where rolname = reader
      and (rolsuper or rolbypassrls or rolcanlogin or rolinherit or rolcreaterole or rolcreatedb or rolreplication))
    or exists (select 1 from pg_roles where rolname = owner_role and (rolsuper or rolbypassrls or rolcanlogin))
    or not exists (select 1 from pg_class where oid = to_regclass('public.big_car_crm_store')
      and relrowsecurity and pg_get_userbyid(relowner) <> owner_role)
  then raise exception 'Unexpected Catalog role or gateway permissions'; end if;

  if exists (
    select 1 from pg_namespace n join pg_class c on c.relnamespace = n.oid
    where n.nspname = any(exposed_schemas) and has_schema_privilege(reader, n.oid, 'USAGE')
      and ((c.relkind in ('r','p','v','m','f') and (
        has_table_privilege(reader,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') or
        has_any_column_privilege(reader,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
        or (c.relkind = 'S' and has_sequence_privilege(reader,c.oid,'SELECT,USAGE,UPDATE')))
  ) or exists (
    select 1 from pg_namespace n join pg_proc p on p.pronamespace = n.oid
    where n.nspname = any(exposed_schemas) and has_schema_privilege(reader,n.oid,'USAGE')
      and p.oid <> rpc_oid and has_function_privilege(reader,p.oid,'EXECUTE')
  ) or exists (
    select 1 from pg_namespace n where n.nspname = any(exposed_schemas)
      and has_schema_privilege(reader,n.oid,'CREATE')
  ) then raise exception 'Unexpected privilege. Re-run the Catalog role audit'; end if;

  original := pg_get_functiondef(rpc_oid);
  if encode(sha256(convert_to(original, 'UTF8')), 'hex') <> reviewed_definition_sha256
    or (length(original) - length(replace(original, original_declaration, ''))) <> length(original_declaration)
    or (length(original) - length(replace(original, original_role_check, ''))) <> length(original_role_check)
  then raise exception 'Existing RPC must match the reviewed disabled definition'; end if;

  bound_definition := replace(original, original_declaration,
    format('account_id constant uuid := %L;', machine_subject));
  bound_definition := replace(bound_definition, original_role_check, format(
    'or claims->>''role'' is distinct from ''bigcar_catalog_reader''
     or claims->>''iss'' is distinct from %L
     or (coalesce(claims->''aud'' = to_jsonb(%L::text), false)
         or coalesce(claims->''aud'' = jsonb_build_array(%L::text), false)) is not true then',
    approved_issuer, approved_audience, approved_audience
  ));

  temporary_membership := not pg_has_role(current_user, owner_role, 'USAGE');
  if temporary_membership then execute format('grant %I to %I', owner_role, current_user); end if;
  execute bound_definition;
  if temporary_membership then execute format('revoke %I from %I', owner_role, current_user); end if;

  if to_regprocedure('public.catalog_read_store(text)')::oid <> rpc_oid
    or has_function_privilege('authenticated', rpc_oid, 'EXECUTE')
    or has_function_privilege('anon', rpc_oid, 'EXECUTE')
  then raise exception 'RPC identity or caller permissions changed unexpectedly'; end if;
  grant bigcar_catalog_reader to authenticator;
end;
$activation$;

commit;
