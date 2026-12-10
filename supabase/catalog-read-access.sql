-- Apply only from the database owner session after approval.
-- Set account_id to the dedicated machine token's subject, and review the exposed
-- schema list in the permission gate against the target project's API settings.
begin;

create role bigcar_catalog_read_owner nologin noinherit nosuperuser nobypassrls
  nocreatedb nocreaterole noreplication;
create role bigcar_catalog_reader nologin noinherit nosuperuser nobypassrls
  nocreatedb nocreaterole noreplication;
grant bigcar_catalog_read_owner to current_user;
grant usage on schema public to bigcar_catalog_reader;
grant usage, create on schema public to bigcar_catalog_read_owner;
grant select (store_key, data, updated_at) on public.big_car_crm_store to bigcar_catalog_read_owner;

create policy bigcar_catalog_read_keys on public.big_car_crm_store
  for select to bigcar_catalog_read_owner
  using (store_key in (
    'line-reservations.json', 'realtime-booking-v2.json',
    'booking-delivery.json', 'stock-import-staging.json'
  ));

create function public.catalog_read_store(requested_key text)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $function$
declare
  account_id constant uuid := '00000000-0000-0000-0000-000000000000';
  claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  payload jsonb;
  item jsonb;
  store_updated_at timestamptz;
begin
  if account_id = '00000000-0000-0000-0000-000000000000'::uuid
    or claims->>'sub' is distinct from account_id::text
    or claims->>'role' is distinct from 'bigcar_catalog_reader' then
    raise exception 'Catalog reader access denied' using errcode = '42501';
  end if;
  if requested_key is null or requested_key not in (
    'line-reservations.json', 'realtime-booking-v2.json',
    'booking-delivery.json', 'stock-import-staging.json'
  ) then
    raise exception 'Catalog store key access denied' using errcode = '42501';
  end if;
  select data, updated_at into payload, store_updated_at
    from public.big_car_crm_store where store_key = requested_key;
  if not found then return null; end if;

  case requested_key
    when 'line-reservations.json' then
      if jsonb_typeof(payload->'byPlate') is distinct from 'object' then return null; end if;
      return jsonb_build_object('storeUpdatedAt', store_updated_at, 'byPlate', coalesce((
        select jsonb_object_agg(key, jsonb_build_object(
          'active', value->'active', 'plateNormalized', value->'plateNormalized'))
        from jsonb_each(payload->'byPlate')
      ), '{}'::jsonb));
    when 'realtime-booking-v2.json' then
      if jsonb_typeof(payload->'queue') is distinct from 'array' then return null; end if;
      return jsonb_build_object('storeUpdatedAt', store_updated_at, 'queue', coalesce((
        select jsonb_agg(jsonb_build_object('plate', value->'plate', 'status', value->'status'))
        from jsonb_array_elements(payload->'queue')
      ), '[]'::jsonb));
    when 'booking-delivery.json' then
      if jsonb_typeof(payload->'records') is distinct from 'array' then return null; end if;
      return jsonb_build_object('records', coalesce((
        select jsonb_agg(jsonb_build_object(
          'plate', value->'plate', 'status', value->'status',
          'workflowStatus', value->'workflowStatus', 'deliveredAt', value->'deliveredAt'))
        from jsonb_array_elements(payload->'records')
      ), '[]'::jsonb));
    when 'stock-import-staging.json' then
      if jsonb_typeof(payload->'items') is distinct from 'array' then return null; end if;
      select value into item from jsonb_array_elements(payload->'items')
        where value->>'id' = payload->>'latestConfirmedId' limit 1;
      if item is null then return null; end if;
      return jsonb_build_object('latestConfirmedId', payload->'latestConfirmedId', 'items',
        jsonb_build_array(jsonb_build_object(
          'id', item->'id', 'status', item->'status', 'source', item->'source',
          'fileName', item->'fileName', 'emailTime', item->'emailTime',
          'confirmedAt', item->'confirmedAt', 'checksum', item->'checksum')));
  end case;
  return null;
end;
$function$;

revoke all on function public.catalog_read_store(text) from public, anon, authenticated, service_role;
grant execute on function public.catalog_read_store(text) to bigcar_catalog_reader;
alter function public.catalog_read_store(text) owner to bigcar_catalog_read_owner;
revoke create on schema public from bigcar_catalog_read_owner;
revoke bigcar_catalog_read_owner from current_user;

-- PUBLIC privileges apply even to a NOINHERIT role. Stop before granting API
-- role switching if the deployed schema grants any unintended capability.
do $gate$
declare
  exposed_schemas constant text[] := array['public', 'storage', 'realtime', 'graphql_public'];
  reader constant text := 'bigcar_catalog_reader';
  unexpected text;
begin
  if pg_has_role(reader,'authenticated','MEMBER') or pg_has_role(reader,'anon','MEMBER')
    or pg_has_role(reader,'service_role','MEMBER') or pg_has_role(reader,'bigcar_catalog_read_owner','MEMBER') then
    raise exception 'Catalog role has unintended membership';
  end if;
  select format('%I.%I', n.nspname, c.relname) into unexpected
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = any(exposed_schemas)
    and has_schema_privilege(reader, n.oid, 'USAGE')
    and (
      (c.relkind in ('r','p','v','m','f') and (
        has_table_privilege(reader,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') or
        has_any_column_privilege(reader,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
      )) or (c.relkind = 'S' and has_sequence_privilege(reader,c.oid,'SELECT,USAGE,UPDATE'))
    )
  limit 1;
  if unexpected is not null then
    raise exception 'Catalog role reaches an extra relation or sequence (%)', unexpected;
  end if;
  select format('%I.%I', n.nspname, p.proname) into unexpected
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = any(exposed_schemas)
    and has_schema_privilege(reader,n.oid,'USAGE')
    and p.oid <> 'public.catalog_read_store(text)'::regprocedure
    and has_function_privilege(reader,p.oid,'EXECUTE')
  limit 1;
  if unexpected is not null then
    raise exception 'Catalog role reaches an extra routine (%)', unexpected;
  end if;
  if exists (select 1 from pg_namespace n where n.nspname = any(exposed_schemas)
    and has_schema_privilege(reader,n.oid,'CREATE')) then
    raise exception 'Catalog role can create objects in an exposed schema';
  end if;
end;
$gate$;

grant bigcar_catalog_reader to authenticator;

commit;
