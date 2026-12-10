-- Read-only preflight for the existing disabled migration. No CRM rows are read.
begin transaction read only;

select
  pg_get_userbyid(p.proowner) as rpc_owner,
  p.prosecdef as security_definer,
  p.provolatile = 's' as stable,
  encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex') as reviewed_definition_sha256,
  pg_get_functiondef(p.oid) as definition_for_review,
  pg_has_role('authenticator', 'bigcar_catalog_reader', 'MEMBER') as gateway_enabled
from pg_proc p
where p.oid = to_regprocedure('public.catalog_read_store(text)');

select polname, polcmd, polroles::regrole[] as roles,
       pg_get_expr(polqual, polrelid) as predicate
from pg_policy
where polrelid = to_regclass('public.big_car_crm_store');

commit;
