-- T-6.05 — Production preflight for migration 008 (NFR-14)
--
-- PURPOSE
-- -------
-- Decide, WITHOUT CHANGING ANYTHING, whether a given PostgreSQL environment
-- satisfies the prerequisites migration 008 depends on:
--
--   1. does the executing role have the authority to alter default privileges
--      for every owner role that matters (postgres, supabase_admin)?
--   2. does it own the tables and the RPC that 008 revokes/grants on?
--   3. what is the current state of policies, table privileges and default ACLs
--      (so the caller knows whether 008 has already taken effect)?
--   4. has migration 006 actually closed EXECUTE on update_member_profile?
--
-- EVERY statement here is SELECT against pg_catalog / information_schema.
-- There is no ALTER, CREATE, DROP, GRANT, REVOKE, INSERT, UPDATE or DELETE.
-- `tools/qa/preflight-t605.mjs --audit` enforces that mechanically.
--
-- HOW TO RUN
-- ----------
-- Paste this whole file into the Supabase dashboard SQL Editor and run it.
-- Read the result grid plus the "VERDICT" rows at the end.
--
-- IMPORTANT — the SQL Editor is NOT necessarily the migration runner.
-- The dashboard runs your SQL as a role of its own choosing (commonly a
-- privileged one such as `postgres` or `supabase_admin`). Supabase's CLI/CI
-- migration runner may run as a different role, and their privileges can
-- differ. Every check below therefore reports `current_user` and `session_user`
-- so a mismatch is visible rather than assumed. See docs/STATUS.md T6.16.6.

-- ---------------------------------------------------------------------------
-- Q1. Who am I, and what can this role do?
-- ---------------------------------------------------------------------------
select
    'Q1 identity' as check,
    current_user as current_user_name,
    session_user as session_user_name,
    (select rolsuper    from pg_roles where rolname = current_user) as is_superuser,
    (select rolinherit  from pg_roles where rolname = current_user) as is_inherit,
    (select rolcreaterole from pg_roles where rolname = current_user) as can_create_role,
    (select rolbypassrls  from pg_roles where rolname = current_user) as bypasses_rls,
    version() as server_version;

-- ---------------------------------------------------------------------------
-- Q2. Does the owner roles this migration must cover exist at all?
--     A missing role is not an error — it simply cannot own defaults — but it
--     must be reported, not silently skipped.
-- ---------------------------------------------------------------------------
select
    'Q2 owner roles' as check,
    r.rolname,
    r.rolsuper,
    r.rolinherit,
    r.rolcreaterole,
    pg_has_role(current_user, r.oid, 'MEMBER') as current_user_is_member,
    pg_has_role(current_user, r.oid, 'USAGE')  as current_user_has_usage,
    (select rolsuper from pg_roles where rolname = current_user) as current_user_is_super
  from pg_roles r
 where r.rolname in ('postgres', 'supabase_admin')
 order by r.rolname;

-- ---------------------------------------------------------------------------
-- Q3. THE GATE THAT MATTERS: would 008 be able to alter defaults for each owner?
--
--     008 requires `pg_has_role(current_user, owner, 'USAGE') OR rolsuper`
--     (NOT 'MEMBER' — a NOINHERIT member reports MEMBER=true and is still
--     refused; measured in T-6.04).
--
--     verdict = 'OK' means 008 can process that owner.
--     verdict = 'BLOCKED' means 008 will raise T-6.04 and roll back.
-- ---------------------------------------------------------------------------
with owners(rolname) as (
    values ('postgres'), ('supabase_admin')
),
me as (
    select current_user::name as who,
           (select rolsuper from pg_roles where rolname = current_user) as sup
)
select
    'Q3 default-priv authority' as check,
    o.rolname as owner_role,
    exists (select 1 from pg_roles r where r.rolname = o.rolname) as owner_exists,
    me.who as executing_as,
    me.sup  as executing_is_super,
    pg_has_role(me.who, o.rolname, 'USAGE') as has_usage,
    case
        when not exists (select 1 from pg_roles r where r.rolname = o.rolname)
            then 'N/A (role absent)'
        when pg_has_role(me.who, o.rolname, 'USAGE') or me.sup
            then 'OK'
        else 'BLOCKED'
    end as verdict
  from owners o cross join me
 order by o.rolname;

-- ---------------------------------------------------------------------------
-- Q4. Which roles will 008 actually process?
--     This mirrors 008 step 3d exactly: pg_class owners UNION pg_default_acl
--     owners for schema public, plus current_user.
-- ---------------------------------------------------------------------------
with owner_union as (
    select pg_catalog.pg_get_userbyid(c.relowner)::name as owner, 'owns objects' as source
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
    union
    select pg_catalog.pg_get_userbyid(d.defaclrole)::name, 'holds default acl'
      from pg_catalog.pg_default_acl d
     where d.defaclnamespace = 'public'::pg_catalog.regnamespace
    union
    select current_user::name, 'current_user'
)
select
    'Q4 roles 008 will visit' as check,
    owner as owner_role,
    string_agg(source, ' + ' order by source) as found_because,
    pg_has_role(current_user, owner, 'USAGE') as has_usage,
    coalesce((select rolsuper from pg_roles where rolname = current_user), false) as executing_is_super,
    case
        when pg_has_role(current_user, owner, 'USAGE')
             or coalesce((select rolsuper from pg_roles where rolname = current_user), false)
            then 'OK'
        else 'BLOCKED'
    end as verdict
  from owner_union
 group by owner
 order by owner;

-- ---------------------------------------------------------------------------
-- Q5. Ownership of the nine application tables.
--     008 runs `revoke all on table ...` and `grant ... to service_role`.
--     Both require the executing role to OWN the table (a non-owner gets
--     "must be owner of relation <t>" — measured in T-6.04).
-- ---------------------------------------------------------------------------
select
    'Q5 table ownership' as check,
    c.relname as table_name,
    pg_catalog.pg_get_userbyid(c.relowner) as owner_role,
    c.relrowsecurity as rls_enabled,
    pg_get_userbyid(c.relowner) = current_user::name as owned_by_current_user
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public'
   and c.relkind = 'r'
   and c.relname in (
       'projects', 'members', 'member_skills', 'tasks', 'recommendations',
       'assignments', 'events', 'embedding_cache', 'ai_runs'
   )
 order by c.relname;

-- ---------------------------------------------------------------------------
-- Q6. Ownership of the RPC.
--     008 re-grants EXECUTE on it; granting requires ownership (revoking does
--     not — measured in T-6.04).
-- ---------------------------------------------------------------------------
select
    'Q6 rpc ownership' as check,
    p.proname as function_name,
    pg_get_function_identity_arguments(p.oid) as arguments,
    pg_catalog.pg_get_userbyid(p.proowner) as owner_role,
    pg_get_userbyid(p.proowner) = current_user::name as owned_by_current_user,
    p.prosecdef as is_security_definer
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public'
   and p.proname = 'update_member_profile'
 order by 3;

-- ---------------------------------------------------------------------------
-- Q7. Default ACLs for BOTH owners — the state 008 is meant to change.
--
--     Expected AFTER 008: only service_role and the owner appear, with
--     service_role holding arwdm on tables and rU on sequences. Any `anon=`,
--     `authenticated=` or bare `=` (PUBLIC) entry means 008 has not taken
--     effect for that owner.
-- ---------------------------------------------------------------------------
select
    'Q7 default acl' as check,
    pg_catalog.pg_get_userbyid(d.defaclrole) as owner_role,
    d.defaclnamespace::regnamespace::text as schema_name,
    case d.defaclobjtype
        when 'r' then 'TABLE'
        when 'S' then 'SEQUENCE'
        when 'f' then 'FUNCTION'
        when 'T' then 'TYPE'
        when 'n' then 'SCHEMA'
        else d.defaclobjtype::text
    end as object_type,
    coalesce(d.defaclacl::text, '(default)') as acl,
    (coalesce(d.defaclacl::text, '') ~ '(^\{|,)(anon|authenticated)=')
      or (coalesce(d.defaclacl::text, '') ~ '(^\{|,)=') as leaks_to_non_server
  from pg_catalog.pg_default_acl d
 order by 2, 3, 4;

-- ---------------------------------------------------------------------------
-- Q8. RLS policies on the public schema.
--     Expected AFTER 008: every row has roles = {service_role}.
--     Any row showing {public} is one of the nine permissive policies 001/003
--     created, i.e. 008 has not run.
-- ---------------------------------------------------------------------------
select
    'Q8 policies' as check,
    schemaname,
    tablename,
    policyname,
    cmd,
    roles::text as roles,
    (roles && '{public}'::name[]) as visible_to_public,
    coalesce(qual, '(none)') as using_expression,
    coalesce(with_check, '(none)') as check_expression
  from pg_catalog.pg_policies
 where schemaname = 'public'
 order by tablename, policyname;

-- ---------------------------------------------------------------------------
-- Q9. Table privileges held by anon / authenticated / PUBLIC.
--     Expected AFTER 008: zero rows.
-- ---------------------------------------------------------------------------
select
    'Q9 table grants to non-server' as check,
    table_schema,
    table_name,
    grantee,
    string_agg(privilege_type, ', ' order by privilege_type) as privileges
  from information_schema.role_table_grants
 where table_schema = 'public'
   and grantee in ('anon', 'authenticated', 'PUBLIC')
 group by table_schema, table_name, grantee
 order by table_name, grantee;

-- ---------------------------------------------------------------------------
-- Q10. Column-level privileges held by anon / authenticated / PUBLIC.
--      A separate grant from Q9: `grant select (title) on projects to anon`
--      would not appear there.
-- ---------------------------------------------------------------------------
select
    'Q10 column grants to non-server' as check,
    table_schema,
    table_name,
    column_name,
    grantee,
    string_agg(privilege_type, ', ' order by privilege_type) as privileges
  from information_schema.column_privileges
 where table_schema = 'public'
   and grantee in ('anon', 'authenticated', 'PUBLIC')
 group by table_schema, table_name, column_name, grantee
 order by table_name, column_name, grantee;

-- ---------------------------------------------------------------------------
-- Q11. Sequence privileges held by anon / authenticated / PUBLIC.
--      Expected AFTER 008: zero rows.
-- ---------------------------------------------------------------------------
select
    'Q11 sequence grants to non-server' as check,
    object_schema,
    object_name,
    grantee,
    string_agg(privilege_type, ', ' order by privilege_type) as privileges
  from information_schema.role_usage_grants
 where object_schema = 'public'
   and grantee in ('anon', 'authenticated', 'PUBLIC')
 group by object_schema, object_name, grantee
 order by object_name, grantee;

-- ---------------------------------------------------------------------------
-- Q12. What privileges does service_role hold on the nine tables?
--      Expected AFTER 008 (R8): exactly DELETE, INSERT, SELECT, UPDATE.
--      TRUNCATE / TRIGGER / REFERENCES present means R8 is not closed.
-- ---------------------------------------------------------------------------
select
    'Q12 service_role table privs' as check,
    table_name,
    string_agg(privilege_type, ', ' order by privilege_type) as privileges,
    bool_or(privilege_type in ('TRUNCATE', 'TRIGGER', 'REFERENCES')) as has_excess
  from information_schema.role_table_grants
 where table_schema = 'public'
   and grantee = 'service_role'
 group by table_name
 order by table_name;

-- ---------------------------------------------------------------------------
-- Q13. MIGRATION 006 — has EXECUTE really been revoked from anon/authenticated?
--
--      Why not just check the function exists: 005 creates it and is clearly
--      applied (its path is served by PostgREST). 006 only changes privileges,
--      and privileges are what this query reads.
--
--      Why aclexplode and not role_routine_grants: when `proacl` is NULL
--      (the PostgreSQL default), the function has EXECUTE granted to PUBLIC.
--      role_routine_grants DOES report that PUBLIC row, but after an explicit
--      REVOKE it reports nothing for PUBLIC — so it cannot distinguish "revoked"
--      from "never granted" reliably enough on its own. aclexplode over
--      coalesce(proacl, acldefault('f', proowner)) shows the effective ACL.
--
--      grantee 0 is PUBLIC. NOTE: pg_get_userbyid(0) returns the literal text
--      'unknown (OID=0)', not 'PUBLIC', so OID 0 is mapped explicitly here.
-- ---------------------------------------------------------------------------
select
    'Q13 rpc execute acl' as check,
    p.proname as function_name,
    pg_get_function_identity_arguments(p.oid) as arguments,
    case when a.grantee = 0 then 'PUBLIC' else coalesce(r.rolname, 'oid:' || a.grantee) end as grantee,
    a.privilege_type,
    a.is_grantable,
    case when a.grantee = 0 then 'PUBLIC (OID 0)' else coalesce(r.rolname, '?') end as resolved_grantee,
    (a.grantee = 0 or coalesce(r.rolname, '') in ('anon', 'authenticated')) as reachable_by_public_roles
  from pg_catalog.pg_proc p
  cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  left join pg_catalog.pg_roles r on r.oid = a.grantee
 where p.pronamespace = 'public'::regnamespace
   and p.proname = 'update_member_profile'
 order by 3, grantee;

-- ---------------------------------------------------------------------------
-- Q14. MIGRATION 006 — verdict.
--
--      'CLOSED'  : PUBLIC does not hold EXECUTE, and service_role does.
--                  This is what 006 + 005 together are supposed to produce.
--      'OPEN'    : PUBLIC (or anon/authenticated) still holds EXECUTE.
--                  Either 006 was never applied, or the function was recreated
--                  after 006 (CREATE OR REPLACE resets privileges when the
--                  function is dropped, and re-grants PUBLIC EXECUTE when
--                  created fresh).
--      'NO FUNC' : the function is absent, so 005 is not applied either.
--
--      A caveat that must not be glossed over: EXECUTE granted to PUBLIC does
--      not by itself mean anon can call the function, because 006's
--      `revoke ... from anon` writes an explicit ACL entry for anon. But the
--      PUBLIC row is still a standing grant to every future role, so it is
--      reported as a finding either way.
-- ---------------------------------------------------------------------------
with f as (
    select p.oid, p.proacl, p.proowner
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'update_member_profile'
),
acl as (
    select f.oid,
           case when a.grantee = 0 then 'PUBLIC' else r.rolname end as grantee
      from f
      cross join lateral aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a
      left join pg_catalog.pg_roles r on r.oid = a.grantee
)
select
    'Q14 migration 006 verdict' as check,
    case
        when not exists (select 1 from f) then 'NO FUNC (005 not applied)'
        when exists (select 1 from acl where grantee in ('PUBLIC', 'anon', 'authenticated'))
            then 'OPEN — EXECUTE still reachable by a non-server role'
        when exists (select 1 from acl where grantee = 'service_role')
            then 'CLOSED — only service_role (and owner) hold EXECUTE'
        else 'UNEXPECTED — no reachable grantee found; inspect Q13 by hand'
    end as verdict,
    (select count(*) from f) as function_count,
    coalesce((select string_agg(distinct grantee, ', ' order by grantee) from acl), '(no acl rows)') as grantees;

-- ---------------------------------------------------------------------------
-- Q15. Migration-history LEDGER availability.
--
--      Deliberately reported, not relied on. `supabase_migrations.schema_migrations`
--      has been reported absent/not exposed in this project. Its absence does
--      NOT mean the migrations were never applied — most of them are provable
--      from the objects they create (see tools/qa/audit-t610-migrations.mjs).
-- ---------------------------------------------------------------------------
select
    'Q15 ledger availability' as check,
    exists (
        select 1 from pg_catalog.pg_namespace where nspname = 'supabase_migrations'
    ) as schema_exists,
    exists (
        select 1
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'supabase_migrations'
           and c.relname = 'schema_migrations'
    ) as table_exists;
