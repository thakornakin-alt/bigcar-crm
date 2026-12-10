-- Apply only from the database owner session after approval.
-- Replace the all-zero UUID in catalog_read_store with the dedicated Auth user's UUID.
begin;

create role bigcar_catalog_read_owner nologin noinherit nosuperuser nobypassrls
  nocreatedb nocreaterole noreplication;
grant bigcar_catalog_read_owner to current_user;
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
    or claims->>'role' is distinct from 'authenticated' then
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
grant execute on function public.catalog_read_store(text) to authenticated;
alter function public.catalog_read_store(text) owner to bigcar_catalog_read_owner;
revoke create on schema public from bigcar_catalog_read_owner;
revoke bigcar_catalog_read_owner from current_user;

commit;
