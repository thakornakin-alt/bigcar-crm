-- Owner review only. Keep the schema list aligned with catalog-read-access.sql
-- and the project's exposed Data API schemas. This returns ACL metadata only.
begin transaction read only;

with roles as (
  select rolname from pg_roles where rolname in ('authenticated', 'bigcar_catalog_reader')
), schemas as (
  select oid, nspname from pg_namespace
  where nspname in ('public', 'storage', 'realtime', 'graphql_public')
), findings as (
  select r.rolname, 'relation' as kind, format('%I.%I', n.nspname, c.relname) as object
  from roles r cross join schemas n join pg_class c on c.relnamespace = n.oid
  where c.relkind in ('r','p','v','m','f') and has_schema_privilege(r.rolname,n.oid,'USAGE')
    and (has_table_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      or has_any_column_privilege(r.rolname,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
  union all
  select r.rolname, 'sequence', format('%I.%I', n.nspname, c.relname)
  from roles r cross join schemas n join pg_class c on c.relnamespace = n.oid
  where c.relkind = 'S' and has_schema_privilege(r.rolname,n.oid,'USAGE')
    and has_sequence_privilege(r.rolname,c.oid,'SELECT,USAGE,UPDATE')
  union all
  select r.rolname, 'routine', p.oid::regprocedure::text
  from roles r cross join schemas n join pg_proc p on p.pronamespace = n.oid
  where has_schema_privilege(r.rolname,n.oid,'USAGE') and has_function_privilege(r.rolname,p.oid,'EXECUTE')
  union all
  select r.rolname, 'schema-create', n.nspname
  from roles r cross join schemas n
  where has_schema_privilege(r.rolname,n.oid,'CREATE')
  union all
  select r.rolname, 'role-membership', parent.rolname
  from roles r cross join pg_roles parent
  where r.rolname <> parent.rolname and pg_has_role(r.rolname,parent.oid,'MEMBER')
)
select * from findings order by rolname, kind, object;

commit;
