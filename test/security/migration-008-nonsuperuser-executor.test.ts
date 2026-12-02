/**
 * T-6.06 — the production failure mode: a NON-SUPERUSER executor.
 * T-6.07 — the authority model is now faithful, and the outcome is two-tier.
 *
 * Production reported, verbatim:
 *
 *   P0001: T-6.04: cannot alter default privileges for owner role(s):
 *   supabase_admin (needs USAGE on supabase_admin; current_user=postgres,
 *   superuser=false, member=false)
 *
 * Every earlier security test ran as PGlite's bootstrap role, which IS a
 * superuser. `pg_has_role(..., 'USAGE') OR rolsuper` therefore held for every
 * owner, and the gate was never exercised as production would exercise it.
 * That is why the suite was green while production aborted.
 *
 * T-6.07 correction to the test model itself. The previous version of this file
 * used `set role migrator` from PGlite's superuser session. That is NOT a
 * faithful non-superuser: `set role` from a superuser session keeps the
 * session's superuser rights, so it can `set role supabase_admin` and alter its
 * defaults — measured, and it made the denial evidence weaker than it looked.
 * The faithful model is `set session authorization`, which actually drops to the
 * target role's privileges (`current_user=migrator, rolsuper=false`). Under it,
 * `set role supabase_admin` and `alter default privileges for role
 * supabase_admin` are both refused. These tests use that model.
 *
 * What is being pinned, and why each assertion matters:
 *
 *   1. 008 refuses, atomically, naming the owner it cannot cover.
 *   2. The refusal leaves the schema untouched (no partial lockdown).
 *   3. The "fails closed" claim is FALSE for the case that matters: when the
 *      uncovered owner holds the open default rule, tables it creates later leak
 *      to anon. This is why skipping the owner is not a fix.
 *   4. A non-superuser has no legitimate route to that owner's default ACL:
 *      every available statement is refused by PostgreSQL.
 *   5. When authority IS present the migration commits and every security
 *      assertion (5a-5f) holds — so the failure is authority, not the SQL.
 *
 * LIMITATION: PGlite is a wasm Postgres (reports 19.x), not Supabase's. It
 * reproduces PostgreSQL's authority rule faithfully — which is the rule that
 * produced the production error — but it cannot prove which memberships the
 * real production role has. See docs/STATUS.md T-6.18 / T-6.19.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { portSqlForPglite } from './rls-harness';

const MIGRATIONS = path.resolve(process.cwd(), 'supabase/migrations');
const LOCKDOWN = '008_lock_down_rls_public_policies.sql';

const readMigration = (name: string) =>
  portSqlForPglite(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));

const APP_TABLES = [
  'projects', 'members', 'member_skills', 'tasks', 'recommendations',
  'assignments', 'events', 'embedding_cache', 'ai_runs',
];

/**
 * The production shape, with the executor's privilege made explicit.
 *
 * `migrator` stands in for Supabase's `postgres`: it owns every table, index and
 * the RPC. It is deliberately NOT a superuser and NOT a member of
 * `supabase_admin`. `supabase_admin` owns nothing and holds the open bootstrap
 * default rule, exactly as production reports.
 *
 * Objects are created and owned as the bootstrap role, then handed to `migrator`
 * with `alter ... owner to`. PGlite cannot run 001..007 under an active
 * `set session authorization` (the session loses rights the migrations need), so
 * ownership transfer is how the same end-state is reached — the state that
 * matters for 008, which only ever asks "who owns this" and "may I act for it".
 */
async function buildProductionShape(opts: {
  /** `grant supabase_admin to migrator` — the escalation the task forbids. */
  member?: 'none' | 'inherit' | 'noinherit';
} = {}): Promise<PGlite> {
  const db = await PGlite.create();
  await db.exec(`
    create role anon nologin noinherit;
    create role authenticated nologin noinherit;
    create role service_role nologin noinherit bypassrls;
    create role supabase_admin nologin noinherit createrole;
    create role migrator nologin createrole;
    grant usage, create on schema public to supabase_admin, migrator;
  `);

  for (const file of fs
    .readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith('.sql') && f < '008')
    .sort()) {
    await db.exec(readMigration(file));
  }

  // migrator is the role that ran the migrations, so it owns what they created.
  for (const table of APP_TABLES) {
    await db.exec(`alter table public.${table} owner to migrator`);
  }
  await db.exec(
    `alter function public.update_member_profile(
       uuid, text, text, text, int, jsonb) owner to migrator`
  );
  await db.exec(`
    alter sequence public.projects_id_seq owner to migrator;
  `).catch(() => {
    // Not every schema shape needs this; ownership of the RPC and tables is what
    // 008's statements require (measured).
  });

  // Platform bootstrap: broad grants on existing tables + supabase_admin's open
  // default rule for future ones.
  await db.exec(`
    grant all on table ${APP_TABLES.map((t) => `public.${t}`).join(', ')}
      to anon, authenticated, service_role;
    alter default privileges for role supabase_admin in schema public
      grant all on tables to anon, authenticated, service_role;
  `);

  if (opts.member === 'inherit') {
    await db.exec('grant supabase_admin to migrator');
  } else if (opts.member === 'noinherit') {
    await db.exec('grant supabase_admin to migrator with inherit false');
  }
  return db;
}


/** Snapshot of everything 008 is supposed to change, so atomicity is checkable. */
async function snapshot(db: PGlite) {
  const one = async (sql: string) => (await db.query<{ n: number }>(sql)).rows[0].n;
  return {
    publicPolicies: await one(
      `select count(*)::int n from pg_catalog.pg_policies
        where schemaname = 'public' and roles && '{public}'::name[]`
    ),
    nonServerTableGrants: await one(
      `select count(*)::int n from information_schema.role_table_grants
        where table_schema = 'public' and grantee in ('anon','authenticated','PUBLIC')`
    ),
    leakingDefaultAcl: await one(
      `select count(*)::int n from pg_catalog.pg_default_acl d
        cross join lateral aclexplode(d.defaclacl) a
        where d.defaclnamespace = 'public'::regnamespace
          and a.grantee <> d.defaclrole
          and (a.grantee = 0
               or pg_catalog.pg_get_userbyid(a.grantee) in ('anon','authenticated'))`
    ),
  };
}

/**
 * Run 008 under a GENUINELY non-superuser session.
 *
 * `set session authorization migrator` replaces the session user, so the session
 * loses the bootstrap role's superuser rights (measured: `current_user=migrator,
 * rolsuper=false`). `set role` does not do this and would let the migration
 * `set role supabase_admin` — a false positive that hides the real boundary.
 *
 * A failed statement poisons the PGlite session ("current transaction is
 * aborted") until it is rolled back. 008's own BEGIN/COMMIT means the abort
 * happens inside its transaction, so an explicit ROLLBACK clears it. That
 * ROLLBACK is what PostgreSQL would do anyway, and it is the mechanism under
 * test in the atomicity case: 008 must change nothing before raising.
 */
const runAsMigrator = async (db: PGlite) => {
  await db.exec('set session authorization migrator');
  try {
    await db.exec(readMigration(LOCKDOWN));
    return { committed: true, error: null as string | null };
  } catch (error) {
    await db.exec('rollback').catch(() => {});
    return { committed: false, error: String((error as Error).message) };
  } finally {
    await db.exec('reset session authorization').catch(() => {});
  }
};

/** Run a single statement as the non-superuser executor, inside a savepoint. */
async function attemptAsMigrator(
  db: PGlite,
  sql: string
): Promise<{ ok: boolean; message: string }> {
  await db.exec('set session authorization migrator');
  await db.exec('begin');
  try {
    await db.exec('savepoint s');
    try {
      await db.exec(sql);
      return { ok: true, message: '' };
    } catch (error) {
      return { ok: false, message: String((error as Error).message) };
    } finally {
      await db.exec('rollback to savepoint s').catch(() => {});
    }
  } finally {
    await db.exec('rollback').catch(() => {});
    await db.exec('reset session authorization').catch(() => {});
  }
}

describe('T-6.06: 008 as a non-superuser executor (the production shape)', () => {
  it('refuses, names supabase_admin, and reports the authority facts', async () => {
    const db = await buildProductionShape();
    try {
      const out = await runAsMigrator(db);
      expect(out.committed, 'a non-superuser with no membership must NOT commit').toBe(false);
      // The message is the operator's only diagnostic; it must name the owner.
      expect(out.error).toContain('supabase_admin');
      expect(out.error).toMatch(/USAGE/);
      // It must say nothing changed, because that is what the rollback does.
      expect(out.error).toMatch(/rolled back|Nothing was changed/i);
      // T-6.07: and it must name the tier it DID rewrite, plus what is still open.
      expect(out.error, 'names the tier it could rewrite').toMatch(
        /Covered owners already rewritten: \[.*migrator.*\]/
      );
      expect(out.error, 'states the rule is still open').toMatch(/open default rule/);
    } finally {
      await db.close();
    }
  }, 120_000);

  it('the session model is genuinely non-superuser (set session authorization)', async () => {
    /*
     * Guards the test harness itself. If a future edit reverts to `set role`,
     * the migration could `set role supabase_admin` and the denial tests below
     * would pass for the wrong reason. These readings make that regression loud.
     */
    const db = await buildProductionShape();
    try {
      await db.exec('set session authorization migrator');
      const { rows } = await db.query<{ cu: string; sup: boolean }>(
        `select current_user::text cu,
                (select rolsuper from pg_catalog.pg_roles where rolname = current_user) sup`
      );
      await db.exec('reset session authorization');
      expect(rows[0], 'the executor must be migrator without superuser').toEqual({
        cu: 'migrator',
        sup: false,
      });

      const setRole = await attemptAsMigrator(db, 'set role supabase_admin');
      expect(setRole.ok, 'a non-member cannot SET ROLE to supabase_admin').toBe(false);
      expect(setRole.message).toMatch(/permission denied to set role/i);
    } finally {
      await db.close();
    }
  }, 120_000);

  it('changes nothing when it refuses — the refusal is atomic', async () => {
    const db = await buildProductionShape();
    try {
      const before = await snapshot(db);
      // Precondition: the schema really is in the reported (open) state.
      expect(before.publicPolicies, 'precondition: 9 open policies').toBe(9);
      expect(before.nonServerTableGrants, 'precondition: anon/auth hold grants').toBeGreaterThan(0);
      expect(before.leakingDefaultAcl, 'precondition: supabase_admin leaks').toBeGreaterThan(0);

      const out = await runAsMigrator(db);
      expect(out.committed).toBe(false);

      const after = await snapshot(db);
      expect(after, 'every reading must be identical after the abort').toEqual(before);
    } finally {
      await db.close();
    }
  }, 120_000);

  it('membership without inheritance still fails — MEMBER is not the predicate', async () => {
    const db = await buildProductionShape({ member: 'noinherit' });
    try {
      await db.exec('set session authorization migrator');
      const { rows } = await db.query<{ u: boolean; m: boolean }>(
        `select pg_has_role(current_user, 'supabase_admin', 'USAGE') u,
                pg_has_role(current_user, 'supabase_admin', 'MEMBER') m`
      );
      await db.exec('reset session authorization');
      // This asymmetry is why 008 gates on USAGE: PostgreSQL permits the ALTER
      // only with effective membership.
      expect(rows[0].m, 'a NOINHERIT member is still a MEMBER').toBe(true);
      expect(rows[0].u, 'but has no USAGE, so it is refused').toBe(false);

      const out = await runAsMigrator(db);
      expect(out.committed).toBe(false);
      expect(out.error).toContain('supabase_admin');
    } finally {
      await db.close();
    }
  }, 120_000);

  it('WITH inheritance it commits — the failure is authority, not the SQL', async () => {
    // This test grants membership ONLY to prove the gate is the cause. The task
    // forbids doing this in production; nothing here touches production.
    const db = await buildProductionShape({ member: 'inherit' });
    try {
      const out = await runAsMigrator(db);
      expect(out.committed, `008 should commit with USAGE: ${out.error ?? ''}`).toBe(true);

      const after = await snapshot(db);
      expect(after.publicPolicies).toBe(0);
      expect(after.nonServerTableGrants).toBe(0);
      expect(after.leakingDefaultAcl).toBe(0);
    } finally {
      await db.close();
    }
  }, 180_000);

  it('a non-superuser cannot reach supabase_admin\'s default ACL by any route', async () => {
    const db = await buildProductionShape();
    try {
      // Each statement is attempted and rolled back to its own savepoint, so a
      // refusal cannot poison the session.
      const attempts: Array<[string, string]> = [
        ['alter default privileges for role supabase_admin',
          `alter default privileges for role supabase_admin in schema public
             revoke all on tables from anon`],
        ['drop owned by supabase_admin', `drop owned by supabase_admin`],
        ['delete from pg_default_acl',
          `delete from pg_catalog.pg_default_acl
            where defaclrole = (select oid from pg_roles where rolname = 'supabase_admin')`],
        ['grant supabase_admin to self', `grant supabase_admin to migrator`],
      ];

      for (const [label, sql] of attempts) {
        const result = await attemptAsMigrator(db, sql);
        expect(result.ok, `UNEXPECTED: "${label}" was permitted for a non-superuser`).toBe(
          false
        );
        expect(result.message, `${label} must be refused with a permission error`).toMatch(
          /permission denied|must be member/i
        );
      }
    } finally {
      await db.close();
    }
  }, 120_000);

  it('skipping the uncovered owner would NOT fail closed — its tables leak to anon', async () => {
    /*
     * 008's comment argues that an uncovered owner "falls back to owner only,
     * which fails closed". That is false when the uncovered owner is the one
     * holding the open default rule, which is exactly the supabase_admin case.
     * This test exists so nobody "fixes" the abort by skipping that owner.
     */
    const db = await buildProductionShape();
    try {
      // migrator's own defaults are closed: what 008 does for owners it covers.
      await db.exec(`
        alter default privileges for role migrator in schema public
          revoke all on tables from anon, authenticated;
      `);

      /*
       * The table must genuinely be created BY supabase_admin: PostgreSQL expands
       * pg_default_acl at CREATE time only, using the creating role as owner.
       * `alter table ... owner to` does NOT re-apply default privileges —
       * measured: a table created by postgres then handed to supabase_admin keeps
       * relacl = NULL and picks up none of its defaults. So the leak can only be
       * reproduced by creating the table as supabase_admin, which a non-superuser
       * session cannot do (`set role supabase_admin` is refused, measured).
       *
       * The session is therefore switched back to the bootstrap role for this one
       * CREATE only. That is a statement about the PLATFORM creating a table — it
       * is not migration 008 running as a superuser, which is what the other tests
       * in this file cover.
       */
      await db.exec(`
        set role supabase_admin;
        create table public.by_supabase_admin(id int);
        reset role;
      `);
      await db.exec(`
        set session authorization migrator;
        create table public.by_migrator(id int);
        reset session authorization;
      `);

      /*
       * Read the ACL itself rather than information_schema.role_table_grants:
       * that view filters to tables the CURRENT user has some privilege on and
       * returned zero rows here even though relacl plainly lists anon/authenticated
       * (measured). aclexplode is the authoritative reading.
       */
      const grantsFor = async (table: string) =>
        (
          await db.query<{ n: number }>(
            `select count(*)::int n
               from pg_catalog.pg_class c
               cross join lateral aclexplode(c.relacl) a
               where c.relnamespace = 'public'::regnamespace
                 and c.relname = $1
                 and a.grantee <> c.relowner
                 and (a.grantee = 0
                      or pg_catalog.pg_get_userbyid(a.grantee)
                         in ('anon','authenticated'))`,
            [table]
          )
        ).rows[0].n;

      expect(await grantsFor('by_migrator'), 'a covered owner fails closed').toBe(0);
      expect(
        await grantsFor('by_supabase_admin'),
        'the uncovered owner leaks — so skipping it is not a safe strategy'
      ).toBeGreaterThan(0);
    } finally {
      await db.close();
    }
  }, 120_000);
});

describe('T-6.07: the two-tier split inside step 3d', () => {
  /**
   * 008 now classifies owners into `v_covered` (actable) and `v_denied`
   * (not actable), rewrites the covered tier, and only then raises naming the
   * denied tier. These tests pin the property that makes the split meaningful:
   * the statement that runs is scoped to the owner it can reach, and the message
   * reports exactly that boundary.
   */
  it('rewrites the covered tier before raising, and names only the denied tier', async () => {
    const db = await buildProductionShape();
    try {
      const out = await runAsMigrator(db);
      expect(out.committed).toBe(false);
      // migrator is named as covered (rewritten), supabase_admin as the blocker.
      expect(out.error).toMatch(/cannot be locked down for owner role\(s\): supabase_admin\b/);
      expect(out.error).toMatch(/Covered owners already rewritten: \[migrator\]/);
      // The denied owner must not be laundered into the "covered" list.
      expect(out.error).not.toMatch(/Covered owners already rewritten: \[[^\]]*supabase_admin/);
    } finally {
      await db.close();
    }
  }, 120_000);

  it('is still atomic: the abort reverts the covered tier too', async () => {
    /*
     * The split rewrites first and raises after, so the rollback is the only
     * thing standing between "reported the boundary" and "left a half-applied
     * security migration". This asserts nothing survives.
     */
    const db = await buildProductionShape();
    try {
      const before = await snapshot(db);
      await runAsMigrator(db);
      const after = await snapshot(db);
      expect(after, 'a two-tier abort must leave no partial lockdown').toEqual(before);
      // And specifically: migrator's own default ACL is back to its prior shape.
      const { rows } = await db.query<{ acl: string | null }>(
        `select defaclacl::text acl from pg_catalog.pg_default_acl d
          where d.defaclnamespace = 'public'::regnamespace
            and d.defaclrole = 'migrator'::regrole`
      );
      expect(
        rows.length === 0 || rows.every((r) => r.acl === null || !r.acl.includes('anon')),
        'no migrator default rule restricting anon may survive the abort'
      ).toBe(true);
    } finally {
      await db.close();
    }
  }, 120_000);

  it('does not touch the denied owner\'s row at all', async () => {
    const db = await buildProductionShape();
    try {
      const readAcl = async () =>
        (
          await db.query<{ acl: string }>(
            `select defaclacl::text acl from pg_catalog.pg_default_acl d
              where d.defaclnamespace = 'public'::regnamespace
                and d.defaclrole = 'supabase_admin'::regrole`
          )
        ).rows[0]?.acl;
      const before = await readAcl();
      expect(before, 'precondition: supabase_admin holds an open rule').toContain('anon');

      await runAsMigrator(db);

      expect(await readAcl(), 'the open rule must be exactly as it was').toBe(before);
    } finally {
      await db.close();
    }
  }, 120_000);
});

