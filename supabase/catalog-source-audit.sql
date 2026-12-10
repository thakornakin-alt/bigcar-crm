-- Review or run using an already approved read-only connection.
-- Returns store key names, timestamps, and counts; never returns booking data.
begin transaction read only;

with expected(store_key) as (
  values ('line-reservations.json'), ('realtime-booking-v2.json'),
    ('realtime-booking-v2-sync-history.json'), ('booking-delivery.json'),
    ('stock-import-staging.json'), ('stock-snapshot.json'), ('stock-snapshot-version.json')
)
select
  expected.store_key,
  source.store_key is not null as present,
  source.updated_at,
  case expected.store_key
    when 'line-reservations.json' then
      case when jsonb_typeof(source.data->'byPlate') = 'object'
        then (select count(*) from jsonb_object_keys(source.data->'byPlate')) end
    when 'realtime-booking-v2.json' then
      case when jsonb_typeof(source.data->'queue') = 'array'
        then jsonb_array_length(source.data->'queue') end
    when 'realtime-booking-v2-sync-history.json' then
      case when jsonb_typeof(source.data) = 'array'
        then jsonb_array_length(source.data) end
    when 'booking-delivery.json' then
      case when jsonb_typeof(source.data->'records') = 'array'
        then jsonb_array_length(source.data->'records') end
    when 'stock-import-staging.json' then
      case when jsonb_typeof(source.data->'items') = 'array'
        then jsonb_array_length(source.data->'items') end
    when 'stock-snapshot.json' then
      case when jsonb_typeof(source.data->'vehicles') = 'array'
        then jsonb_array_length(source.data->'vehicles') end
  end as stored_count
from expected
left join public.big_car_crm_store as source using (store_key)
order by expected.store_key;

-- Inventory possible alternate key names without opening their JSON payloads.
select store_key, updated_at
from public.big_car_crm_store
where store_key ~* '(reserv|book|deliver|stag|stock|sale)'
order by updated_at desc nulls last, store_key;

commit;
