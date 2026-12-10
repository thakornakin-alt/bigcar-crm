-- Metadata only. Run using an approved database-owner session or the
-- connected SQL reviewer. No login is created and no CRM payload is read.
begin transaction read only;

select n.nspname as schema_name, c.relname as object_name, a.grantee = 0 as granted_to_public,
       a.privilege_type, null::text as column_name
from pg_class c join pg_namespace n on n.oid = c.relnamespace
cross join lateral aclexplode(c.relacl) a
where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(temp|toast)'
  and (a.grantee = 0 or a.grantee = to_regrole('bigcar_catalog_sql_login'))
union all
select n.nspname, c.relname, a.grantee = 0, a.privilege_type, att.attname
from pg_attribute att join pg_class c on c.oid = att.attrelid
join pg_namespace n on n.oid = c.relnamespace cross join lateral aclexplode(att.attacl) a
where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(temp|toast)'
  and att.attnum > 0 and not att.attisdropped
  and (a.grantee = 0 or a.grantee = to_regrole('bigcar_catalog_sql_login'))
order by 1, 2, 4;

select n.nspname, p.oid::regprocedure::text as routine, a.grantee = 0 as granted_to_public
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
where (n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(temp|toast)'
    or n.nspname = 'pg_catalog' and p.proname in (
      'lo_create', 'lo_creat', 'lo_from_bytea', 'lo_put', 'lo_import', 'lowrite', 'lo_unlink', 'pg_logical_emit_message'
    ))
  and (a.grantee = 0 or a.grantee = to_regrole('bigcar_catalog_sql_login'))
order by 1, 2;

select d.datname as database_name, a.grantee = 0 as granted_to_public, a.privilege_type
from pg_database d
cross join lateral aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
where d.datallowconn and not d.datistemplate
  and (a.grantee = 0 or a.grantee = to_regrole('bigcar_catalog_sql_login'))
order by 1, 3;

commit;
