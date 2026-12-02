-- Migration: 008_lock_down_rls_public_policies
-- Task: T-6.01 (NFR-13, NFR-14; PRD Bagian 9, 10.1, 16)
--
-- WHY THIS EXISTS
-- ---------------
-- Migrations 001 and 003 created nine policies shaped like:
--
--     create policy "Allow all server access <table>" on <table>
--         for all using (true) with check (true);
--
-- with no `to` clause. Postgres defaults a policy's role list to PUBLIC, so each
-- of those nine policies was effectively "every role may read and write every
-- row". The comment above them said "for MVP project access via server key",
-- but a policy cannot express "only service_role" by accident: the intended
-- audience has to be named.
--
-- The app has no auth layer (verified: no supabase.auth call, no logged-in
-- user), so every request reaches Postgres as service_role and service_role
-- bypasses RLS. Under the current architecture these policies can never fire for
-- a legitimate caller. Their only possible effect is to widen access for anon
-- and authenticated, which is exactly what NFR-14 forbids.
--
-- WHAT THIS MIGRATION DOES
-- ------------------------
-- 1. Drops each untargeted policy and replaces it with one of the same shape
--    scoped `to service_role`. RLS stays enabled, exactly one role is named, and
--    that role is the only one the server uses. Migration 001 created eight of
--    those policies and migration 003 the ninth on `member_skills`; the loop is
--    driven by pg_policies so a later table with the same mistaken shape cannot
--    survive silently.
--
-- 2. Revokes table privileges from PUBLIC, anon and authenticated, then grants
--    service_role only what the server uses. Both halves are needed: policies
--    decide which rows a role may touch, privileges decide whether it may touch
--    the table at all. A Supabase project bootstraps `grant all` on every public
--    table to anon and authenticated, so removing the policy alone would leave
--    a future `create policy ... to public` one statement away from exposure.
--
-- 3. Re-asserts the RPC boundary from 005/006, sweeps any public table the
--    explicit list missed, and asserts the end state inside the transaction so
--    a half-locked schema aborts instead of shipping.
--
-- The drop and its replacement happen in one transaction, so no table is ever
-- without a policy for service_role.
--
-- WHAT THIS MIGRATION DELIBERATELY DOES NOT DO
-- --------------------------------------------
-- - It does not disable RLS on any table (NFR-13).
-- - It does not grant anything to anon or authenticated (no proven need).
-- - It DOES change the project's default privileges (step 3d, added in T-6.02):
--   a table created later no longer inherits `grant all` for anon/authenticated.
--   The defaults are set only for roles that already own objects in `public` or
--   already hold default privileges there — a role that has never created
--   anything gets nothing invented for it.
-- - It does not touch data. It contains no INSERT/UPDATE/DELETE on user rows.
-- - It does not assume service_role is client-safe; it treats service_role as a
--   server-only credential, which is the only reading consistent with NFR-12
--   and NFR-20 (the secret must never reach the browser bundle).
-- - It does not change `embedding_cache`'s access model beyond scoping: the
--   cache is a global, cross-project table by design (content_hash is unique
--   across projects), so a project-scoped policy there would be wrong. It is
--   server-only, which is what the cache already was.
--
-- ROLLBACK
-- --------
-- See the DOWN section at the end of this file (commented out). Rolling back
-- restores the pre-T-6.01 state, i.e. it re-opens the NFR-14 gap; it exists only
-- so the change is reversible, not as a recommended action.
--
-- COMPATIBILITY NOTE
-- ------------------
-- `grant execute on function ... to service_role` in migration 005/006 used an
-- unqualified parameter type list (`UUID, TEXT, TEXT, TEXT, INT, JSONB`). That
-- resolves only if the caller's search_path can see those type names, which is
-- the default on a stock Postgres but is not guaranteed. This migration uses
-- `pg_catalog.`-qualified types so it cannot fail on search_path grounds.

begin;

-- ---------------------------------------------------------------------------
-- 1. Replace every untargeted (`to public`) permissive policy with a
--    service_role-scoped one.
--
--    The loop is driven by pg_policies rather than a hardcoded list so that a
--    table added later with the same mistaken shape cannot silently survive.
--    It only matches policies whose roles are exactly {public} AND whose
--    USING/CHECK expression is literally `true`, so it cannot accidentally
--    rewrite a policy someone wrote on purpose.
-- ---------------------------------------------------------------------------
do $$
declare
    v_rec record;
begin
    for v_rec in
        select schemaname, tablename, policyname
        from pg_catalog.pg_policies
        where schemaname = 'public'
          and cmd = 'ALL'
          and roles = '{public}'::name[]
          and coalesce(qual, 'true') in ('true', '(true)')
          and coalesce(with_check, 'true') in ('true', '(true)')
    loop
        -- Drop and recreate inside one transaction: there is never a window in
        -- which the table has no policy for service_role.
        execute format(
            'drop policy if exists %I on %I.%I',
            v_rec.policyname, v_rec.schemaname, v_rec.tablename
        );
        execute format(
            'create policy %I on %I.%I for all to service_role using (true) with check (true)',
            'Service role full access ' || v_rec.tablename,
            v_rec.schemaname, v_rec.tablename
        );
        raise notice 'T-6.01: scoped policy on %.% recreated for service_role only',
            v_rec.schemaname, v_rec.tablename;
    end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- 2. Strip table privileges from every role that is not the server.
--
--    Ordering: revoke first, grant after. A failure in either aborts the whole
--    transaction, so a table is never left readable-but-unwritable or the
--    reverse.
-- ---------------------------------------------------------------------------
revoke all on table
    public.projects,
    public.members,
    public.member_skills,
    public.tasks,
    public.recommendations,
    public.assignments,
    public.events,
    public.embedding_cache,
    public.ai_runs
from public;

revoke all on table
    public.projects,
    public.members,
    public.member_skills,
    public.tasks,
    public.recommendations,
    public.assignments,
    public.events,
    public.embedding_cache,
    public.ai_runs
from anon;

revoke all on table
    public.projects,
    public.members,
    public.member_skills,
    public.tasks,
    public.recommendations,
    public.assignments,
    public.events,
    public.embedding_cache,
    public.ai_runs
from authenticated;

-- 3. Re-grant exactly what the server needs, to service_role only.
--
--    Mirrors the current query surface of lib/db/** and app/api/**: PostgREST
--    needs SELECT/INSERT/UPDATE/DELETE to serve those queries; it does not need
--    TRUNCATE, REFERENCES or TRIGGER. `maintain` (PG 17+) is not granted either;
--    a future VACUUM/ANALYZE by a non-owner would need it, but nothing today
--    does, so it stays off.
grant select, insert, update, delete on table
    public.projects,
    public.members,
    public.member_skills,
    public.tasks,
    public.recommendations,
    public.assignments,
    public.events,
    public.embedding_cache,
    public.ai_runs
to service_role;

-- 3a. Trim what service_role does not need.
--
--     The bootstrap grant was `all` (arwdDxtm), which includes TRUNCATE,
--     TRIGGER and REFERENCES. The `grant` above adds rights, it does not remove
--     any, so service_role keeps those three unless they are revoked.
--
--     PostgREST issues SELECT/INSERT/UPDATE/DELETE only, and nothing in app/ or
--     lib/ truncates a table, creates a trigger, or declares a foreign key at
--     runtime. All three are revoked so service_role holds exactly what the
--     server uses.
--
--     This only touches service_role's own grants. Table ownership stays with
--     the owner role, so DDL and FK creation by migrations are unaffected.
revoke truncate, trigger, references on table
    public.projects,
    public.members,
    public.member_skills,
    public.tasks,
    public.recommendations,
    public.assignments,
    public.events,
    public.embedding_cache,
    public.ai_runs
from service_role;

-- 3b. Anything the list above missed. The nine statements are explicit so this
--     migration reads as the fix it is, but a table that exists in `public` and
--     is not in that list would keep its bootstrap grants while sitting behind
--     no service_role policy. The loop closes that: it enables RLS, revokes from
--     the three non-server roles and grants the same four privileges to
--     service_role, so the end state is uniform. It is a no-op on the schema
--     this migration was written for.
--
--     RLS is enabled here rather than assumed: step 5a refuses to commit while
--     any public table has it off, so a stray table without RLS would otherwise
--     abort the whole migration.
do $$
declare
    v_rec record;
begin
    for v_rec in
        select c.relname
        from pg_catalog.pg_class c
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relkind = 'r'
          and c.relname <> all (array[
              'projects', 'members', 'member_skills', 'tasks', 'recommendations',
              'assignments', 'events', 'embedding_cache', 'ai_runs'
          ])
    loop
        execute format('alter table public.%I enable row level security', v_rec.relname);
        execute format(
            'revoke all on table public.%I from public, anon, authenticated',
            v_rec.relname
        );
        execute format(
            'grant select, insert, update, delete on table public.%I to service_role',
            v_rec.relname
        );
        execute format(
            'revoke truncate, trigger, references on table public.%I from service_role',
            v_rec.relname
        );
        raise notice 'T-6.01: public table % not in the explicit list, privileges scoped to service_role',
            v_rec.relname;
    end loop;
end
$$;

-- 3d. Default privileges: the reason a NEW table stayed exposed.
--
--     Steps 2-3 fix the tables that exist. A table created afterwards is granted
--     by `pg_default_acl`, not by any statement above, so without this step the
--     next migration reintroduces the NFR-14 gap.
--
--     The trap: `alter default privileges ... ` applies to ONE owner role — the
--     one running it unless `for role` names another. A role with CREATE on the
--     schema that makes its own table does not inherit postgres's defaults, so
--     setting a single owner's defaults is not enough (measured: a table made by
--     a separate role received nothing but its own owner grant).
--
--     WHICH ROLES. A role's defaults only matter if that role can still create
--     something, so the set is drawn from two catalogues and unioned:
--
--       a. owners of objects already in `public` (pg_class) — the role that
--          made the tables that exist;
--       b. owners that already HAVE a pg_default_acl row for `public` — a role
--          that set defaults but owns no object yet.
--
--     (b) is not optional. On Supabase, `supabase_admin` holds open default
--     privileges for `public` while owning none of the app's tables. Deriving
--     from pg_class alone silently missed it and left its defaults wide open
--     (T-6.03 measured this: 008 aborted at the step-5 assertions instead of
--     being deployable). A role in (b) has demonstrably expressed an intent
--     about future objects, so it is not a guess to process it.
--
--     Roles that merely hold CREATE are NOT included: they have neither objects
--     nor defaults, so any defaults written for them would be invented. Their
--     first table is caught by the sweep in step 3b on the next run.
--
--     TWO TIERS OF AUTHORITY (T-6.07). Steps 1-3 and 3b need only object
--     ownership, which the role that ran migrations 001-007 always has. Step 3d
--     additionally needs the right to act FOR each owner, and that right is not
--     uniform. Measured on a faithful non-superuser session (set session
--     authorization, rolsuper=false):
--
--       alter default privileges (own role)          -> allowed
--       alter default privileges for role postgres   -> allowed (USAGE)
--       alter default privileges for supabase_admin  -> DENIED
--       set role supabase_admin                      -> DENIED
--       drop owned by / reassign owned by            -> DENIED
--       update pg_default_acl                        -> DENIED
--       create event trigger                         -> DENIED (superuser only)
--
--     So on Supabase's `postgres` (an admin role that is NOT a superuser and not
--     a member of `supabase_admin`), tier (b) for `supabase_admin` is not
--     reachable by any legitimate mechanism. That is a platform boundary, not a
--     bug to work around, and no statement in this file pretends otherwise.
--
--     WHAT HAPPENS INSTEAD. Every owner is classified before anything is changed:
--
--       covered   — pg_has_role(current_user, X, 'USAGE') OR rolsuper.
--                   Its defaults are rewritten. This is the tier `postgres` can do.
--       uncovered — anything else. Its defaults cannot be touched by this
--                   executor, so the migration does NOT silently skip them.
--
--     If any owner is uncovered, the transaction ABORTS at the end of this block,
--     after the covered owners have been rewritten, naming the uncovered owners
--     and stating exactly what remains open. The abort is deliberate: committing
--     while an open default rule survives would ship a schema that looks locked
--     down and is not. See assertion 5f, which also fails on that condition.
--
--     WHY NOT SKIP. Skipping was an earlier behaviour and it was unsound. Measured
--     in T-6.06: a table created by a role whose open default rule survived
--     received 14 grants to anon/authenticated, while a table created by a
--     covered role received none. The claim that an uncovered owner "fails
--     closed" is FALSE when that owner is the one holding the open rule.
--
--     WHAT THE OPERATOR CAN DO. Nothing in SQL, as the table above shows. The
--     options are: (i) run this migration through a channel whose role has
--     authority over supabase_admin (a superuser, or `supabase db push` as a
--     role that does), or (ii) have the project owner close that
--     platform-level rule. Both are decisions above this migration's pay grade,
--     so it reports the boundary instead of guessing a workaround.
--
--     EFFECT IS FORWARD-ONLY. Rows exist in pg_default_acl as soon as this
--     commits. Covered owners' new tables inherit the locked-down rule.
do $$
declare
    v_owner name;
    v_owner_set name[];
    v_owner_source text;
    v_covered name[] := array[]::name[];
    v_denied name[] := array[]::name[];
    v_denied_detail text := '';
begin
    select array_agg(distinct o)
      into v_owner_set
      from (
            -- (a) roles that already own an object in the schema
            select pg_catalog.pg_get_userbyid(c.relowner)::name as o
              from pg_catalog.pg_class c
              join pg_catalog.pg_namespace n on n.oid = c.relnamespace
             where n.nspname = 'public'
            union
            -- (b) roles that already hold default privileges for the schema
            select pg_catalog.pg_get_userbyid(d.defaclrole)::name
              from pg_catalog.pg_default_acl d
             where d.defaclnamespace = 'public'::pg_catalog.regnamespace
           ) s;

    if v_owner_set is null or cardinality(v_owner_set) = 0 then
        v_owner_set := array[current_user::name];
    end if;

    -- The role running this migration always counts, even if it owns nothing yet.
    if not (current_user::name = any (v_owner_set)) then
        v_owner_set := v_owner_set || current_user::name;
    end if;

    -- Classify every owner BEFORE changing anything. Two tiers (see the 3d
    -- comment): owners this session can act for, and owners it cannot.
    -- 'USAGE' (not 'MEMBER') is the predicate PostgreSQL applies here: a
    -- NOINHERIT member has MEMBER=true but USAGE=false and is still refused.
    select coalesce(array_agg(o order by o), array[]::name[])
      into v_covered
      from unnest(v_owner_set) as o
     where pg_catalog.pg_has_role(current_user, o, 'USAGE')
        or (select rolsuper from pg_catalog.pg_roles where rolname = current_user);

    select coalesce(array_agg(o order by o), array[]::name[])
      into v_denied
      from unnest(v_owner_set) as o
     where not (
             pg_catalog.pg_has_role(current_user, o, 'USAGE')
             or (select rolsuper from pg_catalog.pg_roles where rolname = current_user)
           );

    -- Rewrite the tier this executor is allowed to rewrite. Doing this before
    -- raising means the error below describes only what genuinely remains open,
    -- and the transaction still rolls all of it back.
    foreach v_owner in array v_covered
    loop
        -- Record where this owner came from, so the notice is diagnostic rather
        -- than a bare role name.
        select case
                 when exists (select 1 from pg_catalog.pg_class c
                               join pg_catalog.pg_namespace n on n.oid = c.relnamespace
                              where n.nspname = 'public'
                                and pg_catalog.pg_get_userbyid(c.relowner)::name = v_owner)
                  and exists (select 1 from pg_catalog.pg_default_acl d
                               where d.defaclnamespace = 'public'::pg_catalog.regnamespace
                                 and pg_catalog.pg_get_userbyid(d.defaclrole)::name = v_owner)
                      then 'owns objects and has default privileges'
                 when exists (select 1 from pg_catalog.pg_default_acl d
                               where d.defaclnamespace = 'public'::pg_catalog.regnamespace
                                 and pg_catalog.pg_get_userbyid(d.defaclrole)::name = v_owner)
                      then 'default privileges only (owns no object)'
                 else 'owns objects'
               end
          into v_owner_source;

        -- Non-server roles get nothing by default on new tables or sequences.
        execute format(
            'alter default privileges for role %I in schema public revoke all on tables from public, anon, authenticated',
            v_owner
        );
        execute format(
            'alter default privileges for role %I in schema public revoke all on sequences from public, anon, authenticated',
            v_owner
        );
        -- service_role keeps TRUNCATE/TRIGGER/REFERENCES from the bootstrap's
        -- `grant all` unless they are revoked too; `revoke all` above only
        -- applies to the three non-server roles.
        execute format(
            'alter default privileges for role %I in schema public revoke truncate, trigger, references on tables from service_role',
            v_owner
        );

        -- The server keeps exactly the privileges it uses.
        execute format(
            'alter default privileges for role %I in schema public grant select, insert, update, delete on tables to service_role',
            v_owner
        );
        execute format(
            'alter default privileges for role %I in schema public grant usage, select on sequences to service_role',
            v_owner
        );

        raise notice 'T-6.04: default privileges set for owner % [%]', v_owner, v_owner_source;
    end loop;

    -- Owners this executor cannot act for are NOT skipped. Skipping would commit
    -- a schema whose open default rule still hands future tables to anon, which
    -- is the gap NFR-14 exists to close (T-6.06 measured 14 grants on a table
    -- created by an uncovered owner). Refuse, and say precisely what is open.
    if cardinality(v_denied) > 0 then
        select string_agg(
                   format('%s (current_user=%s, superuser=%s, member=%s)',
                          d, current_user,
                          -- Cast to text: %s on a boolean yields 't'/'f', which is
                          -- easy to misread in a diagnostic an operator must act on.
                          (select rolsuper from pg_catalog.pg_roles where rolname = current_user)::text,
                          pg_catalog.pg_has_role(current_user, d, 'MEMBER')::text),
                   '; ' order by d
               )
          into v_denied_detail
          from unnest(v_denied) as d;

        raise exception
            'T-6.07: default privileges cannot be locked down for owner role(s): %. '
            'These owners keep an open default rule, so a table they create later would be '
            'granted to anon/authenticated. PostgreSQL allows "alter default privileges for '
            'role X" only for X itself, a superuser, or a member with USAGE; this session is '
            'none of those for these roles, and no other mechanism exists (set role, drop owned, '
            'reassign owned and direct catalog writes are all refused — measured). '
            'Covered owners already rewritten: [%]. '
            'To finish: apply this migration through a channel whose role has authority over '
            'these owners (a superuser, or Supabase''s own migration runner as such a role), or '
            'have the project owner close that platform-level default rule. '
            'Nothing was changed — this transaction is rolled back.',
            v_denied_detail,
            coalesce(array_to_string(v_covered, ', '), '(none)');
    end if;
end
$$;

-- Sequences: all nine tables use UUID primary keys with a default, so there is
-- no sequence to grant on today. Kept explicit so a future `bigserial` column
-- is an obvious gap rather than a silent one.
do $$
declare
    v_rec record;
begin
    for v_rec in
        select sequence_schema, sequence_name
        from information_schema.sequences
        where sequence_schema = 'public'
    loop
        execute format(
            'revoke all on sequence %I.%I from public, anon, authenticated',
            v_rec.sequence_schema, v_rec.sequence_name
        );
        execute format(
            'grant usage, select on sequence %I.%I to service_role',
            v_rec.sequence_schema, v_rec.sequence_name
        );
        raise notice 'T-6.01: sequence %.% scoped to service_role',
            v_rec.sequence_schema, v_rec.sequence_name;
    end loop;
end
$$;

-- 4. Re-assert the RPC boundary from migrations 005/006, in case either was
--    skipped on an environment whose migration history is not linear.
revoke execute on function public.update_member_profile(
    pg_catalog.uuid, pg_catalog.text, pg_catalog.text, pg_catalog.text,
    pg_catalog.int4, pg_catalog.jsonb
) from public, anon, authenticated;

grant execute on function public.update_member_profile(
    pg_catalog.uuid, pg_catalog.text, pg_catalog.text, pg_catalog.text,
    pg_catalog.int4, pg_catalog.jsonb
) to service_role;

-- 5. Assert the end state inside the transaction. If any table still has a
--    policy visible to public/anon/authenticated, or RLS is off anywhere, the
--    transaction aborts rather than shipping a half-locked schema.
do $$
declare
    v_bad record;
    v_count int;
begin
    -- 5a. Every table in the public schema must have RLS enabled (NFR-13).
    select count(*) into v_count
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
      and not c.relrowsecurity;

    if v_count > 0 then
        raise exception 'T-6.01: % table(s) in public still have RLS disabled', v_count;
    end if;

    -- 5b. No policy may be visible to public, anon or authenticated.
    select count(*) into v_count
    from pg_catalog.pg_policies
    where schemaname = 'public'
      and (
          roles && '{public,anon,authenticated}'::name[]
          or roles = '{}'::name[]  -- an empty role list is also PUBLIC
      );

    if v_count > 0 then
        for v_bad in
            select tablename, policyname, roles::text
            from pg_catalog.pg_policies
            where schemaname = 'public'
              and (roles && '{public,anon,authenticated}'::name[] or roles = '{}'::name[])
        loop
            raise warning 'T-6.01: leftover policy % on % for roles %',
                v_bad.policyname, v_bad.tablename, v_bad.roles;
        end loop;
        raise exception 'T-6.01: % policy/policies still visible to a non-server role', v_count;
    end if;

    -- 5c. anon/authenticated must hold no privilege on any public table.
    select count(*) into v_count
    from information_schema.role_table_grants
    where table_schema = 'public'
      and grantee in ('anon', 'authenticated', 'PUBLIC');

    if v_count > 0 then
        raise exception 'T-6.01: % privilege grant(s) still held by anon/authenticated/PUBLIC', v_count;
    end if;

    -- 5d. Neither may reach a column directly either. Column privileges are a
    --     separate grant from the table-level ones above, so `grant select
    --     (title) on projects to anon` would pass 5c and still expose data.
    select count(*) into v_count
    from information_schema.column_privileges
    where table_schema = 'public'
      and grantee in ('anon', 'authenticated', 'PUBLIC');

    if v_count > 0 then
        raise exception 'T-6.01: % column privilege(s) still held by anon/authenticated/PUBLIC', v_count;
    end if;

    -- 5e. Same for sequences, which is the other place a bootstrap grant lands.
    select count(*) into v_count
    from information_schema.role_usage_grants
    where object_schema = 'public'
      and grantee in ('anon', 'authenticated', 'PUBLIC');

    if v_count > 0 then
        raise exception 'T-6.01: % sequence privilege(s) still held by anon/authenticated/PUBLIC', v_count;
    end if;

    -- 5f. No default privilege may grant a future table or sequence to a
    --     non-server role. This is the check that keeps R7 closed: the rows in
    --     pg_default_acl are what a table created later will inherit.
    select count(*) into v_count
    from pg_catalog.pg_default_acl d
    cross join lateral aclexplode(d.defaclacl) a
    where d.defaclnamespace = 'public'::regnamespace
      and a.grantee <> d.defaclrole                 -- never count the owner's own row
      and (
          a.grantee = 0                              -- 0 is PUBLIC
          or (select rolname from pg_catalog.pg_roles r where r.oid = a.grantee)
             in ('anon', 'authenticated')
      );

    if v_count > 0 then
        raise exception 'T-6.01: % default privilege(s) still grant anon/authenticated/PUBLIC on new objects', v_count;
    end if;
end
$$;

commit;

-- ---------------------------------------------------------------------------
-- DOWN (rollback) — not executed. Restores the pre-T-6.01 state, including its
-- NFR-14 gap. Uncomment only to revert the fix.
-- ---------------------------------------------------------------------------
-- begin;
-- drop policy if exists "Service role full access projects"        on public.projects;
-- drop policy if exists "Service role full access members"         on public.members;
-- drop policy if exists "Service role full access member_skills"   on public.member_skills;
-- drop policy if exists "Service role full access tasks"           on public.tasks;
-- drop policy if exists "Service role full access recommendations" on public.recommendations;
-- drop policy if exists "Service role full access assignments"     on public.assignments;
-- drop policy if exists "Service role full access events"          on public.events;
-- drop policy if exists "Service role full access embedding_cache" on public.embedding_cache;
-- drop policy if exists "Service role full access ai_runs"         on public.ai_runs;
-- create policy "Allow all server access projects"        on public.projects        for all using (true) with check (true);
-- create policy "Allow all server access members"         on public.members         for all using (true) with check (true);
-- create policy "Allow all server access member_skills"   on public.member_skills   for all using (true) with check (true);
-- create policy "Allow all server access tasks"           on public.tasks           for all using (true) with check (true);
-- create policy "Allow all server access recommendations" on public.recommendations for all using (true) with check (true);
-- create policy "Allow all server access assignments"     on public.assignments     for all using (true) with check (true);
-- create policy "Allow all server access events"          on public.events          for all using (true) with check (true);
-- create policy "Allow all server access embedding_cache" on public.embedding_cache for all using (true) with check (true);
-- create policy "Allow all server access ai_runs"         on public.ai_runs         for all using (true) with check (true);
-- grant all on table public.projects, public.members, public.member_skills,
--     public.tasks, public.recommendations, public.assignments, public.events,
--     public.embedding_cache, public.ai_runs to anon, authenticated, service_role;
-- commit;
