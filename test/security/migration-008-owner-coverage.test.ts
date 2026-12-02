/**
 * T-6.04 — migration 008 must process EVERY role that sets default privileges,
 * including one that owns no table, and must FAIL LOUDLY when it lacks the
 * authority to do so.
 *
 * Background. T-6.03 found 008 aborting on a production-shaped schema because
 * step 3d derived owner roles from `pg_class` alone. Supabase's `supabase_admin`
 * holds open default privileges for `public` while owning none of the app's
 * tables, so it was never visited and its open defaults survived. That fix is
 * now in 008: the owner set is `pg_class` owners UNION `pg_default_acl` owners.
 *
 * The second half of this file is about failure. PostgreSQL allows
 * `alter default privileges for role X` only for X itself, a superuser, or a
 * member with effective USAGE. The old code `continue`d past such an owner with
 * only a NOTICE, trusting assertion 5f to catch it — which 5f does NOT do when
 * the leftover grants only service_role extra privileges. That skip is now a
 * hard exception (T-6.07): covered owners are rewritten, then the transaction
 * aborts naming the owners it could not reach.
 *
 * LIMITATION, stated up front: this runs on PGlite (a wasm Postgres), not on
 * Supabase. It proves the SQL logic and PostgreSQL's authority rule. It does
 * NOT prove the production migration role's memberships — see docs/STATUS.md
 * T6.15.7.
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

/** 008 with its own BEGIN/COMMIT stripped, so a test can nest it in a transaction. */
function lockdownBody(): string {
  return readMigration(LOCKDOWN)
    .replace(/^\s*begin\s*;\s*$/im, '')
    .replace(/^\s*commit\s*;\s*$/im, '');
}

const APP_TABLES = [
  'projects', 'members', 'member_skills', 'tasks', 'recommendations',
  'assignments', 'events', 'embedding_cache', 'ai_runs',
];

/**
 * A database shaped like Supabase, parameterised on the one thing that varies:
 * which roles hold open default privileges for `public`.
 */
async function buildProject(opts: {
  /** Roles that get the open bootstrap default ACL (anon/auth/service_role → all). */
  openDefaultsFor: string[];
  /** Extra statements after 001..007, e.g. grants that mimic the bootstrap. */
  before?: string;
}): Promise<PGlite> {
  const db = await PGlite.create();
  await db.exec(`
    create role anon nologin noinherit;
    create role authenticated nologin noinherit;
    create role service_role nologin noinherit bypassrls;
    create role supabase_admin nologin noinherit createrole;
    grant usage, create on schema public to supabase_admin;
  `);

  for (const file of fs
    .readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith('.sql') && f < '008')
    .sort()) {
    await db.exec(readMigration(file));
  }

  // Supabase bootstraps `grant all` on every public table to the API roles.
  await db.exec(`
    grant all on table ${APP_TABLES.map((t) => `public.${t}`).join(', ')}
      to anon, authenticated, service_role;
  `);

  for (const owner of opts.openDefaultsFor) {
    await db.exec(`
      alter default privileges for role ${owner} in schema public
        grant all on tables to anon, authenticated, service_role;
    `);
  }

  if (opts.before) await db.exec(opts.before);
  return db;
}

interface AclRow {
  owner: string;
  objtype: string;
  acl: string;
}

async function defaultAcl(db: PGlite): Promise<AclRow[]> {
  const { rows } = await db.query<AclRow>(
    `select pg_get_userbyid(defaclrole) as owner,
            defaclobjtype as objtype,
            defaclacl::text as acl
       from pg_default_acl
      where defaclnamespace = 'public'::regnamespace
      order by owner, objtype`
  );
  return rows;
}

/** ACL entries that hand anything to a non-server role. */
function nonServerEntries(rows: AclRow[]): string[] {
  const bad: string[] = [];
  for (const row of rows) {
    if (/(^\{|,)(anon|authenticated)=/.test(row.acl)) bad.push(`${row.owner}/${row.objtype}: ${row.acl}`);
    // PUBLIC shows up as an entry with an empty grantee, i.e. "{=r/...}" or ",=r/"
    if (/(^\{|,)=/.test(row.acl)) bad.push(`${row.owner}/${row.objtype} PUBLIC: ${row.acl}`);
  }
  return bad;
}

async function tableGrants(db: PGlite, table: string): Promise<Record<string, string[]>> {
  const { rows } = await db.query<{ grantee: string; privilege_type: string }>(
    `select grantee, privilege_type from information_schema.role_table_grants
      where table_schema = 'public' and table_name = $1
      order by grantee, privilege_type`,
    [table]
  );
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.grantee] ??= []).push(r.privilege_type);
  return out;
}

describe('T-6.04 — how the owner set is found', () => {
  it('the migration reads BOTH pg_class and pg_default_acl', () => {
    // A source-level guard: if someone reverts the union to a pg_class-only
    // scan, the behavioural tests below would still pass on a schema where
    // supabase_admin happens to own a table. This makes the dependency explicit.
    const sql = readMigration(LOCKDOWN);
    expect(sql, 'owners must be unioned with pg_default_acl owners').toMatch(
      /pg_catalog\.pg_default_acl[\s\S]{0,200}?union|union[\s\S]{0,200}?pg_catalog\.pg_default_acl/
    );
    expect(sql, 'pg_class owners must still be included').toMatch(/pg_catalog\.pg_class/);
  });

  it('owner with a table AND default acl is processed', async () => {
    // postgres owns the tables and also holds an open default ACL.
    const db = await buildProject({ openDefaultsFor: ['postgres'] });
    try {
      await db.exec(readMigration(LOCKDOWN));
      const rows = await defaultAcl(db);
      const owners = new Set(rows.map((r) => r.owner));
      expect(owners.has('postgres')).toBe(true);
      expect(nonServerEntries(rows)).toEqual([]);
    } finally {
      await db.close();
    }
  }, 180_000);

  it('owner with ONLY a default acl and no table is still processed', async () => {
    // This is the T-6.03 defect. supabase_admin owns nothing in public.
    const db = await buildProject({ openDefaultsFor: ['postgres', 'supabase_admin'] });
    try {
      const owned = await db.query<{ n: number }>(
        `select count(*)::int as n from pg_class c
           join pg_namespace n2 on n2.oid = c.relnamespace
          where n2.nspname = 'public' and pg_get_userbyid(c.relowner) = 'supabase_admin'`
      );
      expect(owned.rows[0].n, 'precondition: supabase_admin owns no table').toBe(0);

      await db.exec(readMigration(LOCKDOWN));

      const rows = await defaultAcl(db);
      const owners = new Set(rows.map((r) => r.owner));
      expect(owners.has('supabase_admin'), 'supabase_admin must have been processed').toBe(true);
      expect(nonServerEntries(rows), 'no anon/authenticated/PUBLIC left on any owner').toEqual([]);
    } finally {
      await db.close();
    }
  }, 180_000);

  it('a role that merely has CREATE — no objects, no defaults — is not invented', async () => {
    // Processing such a role would be guessing. It must be excluded, and the
    // migration must still commit.
    const db = await buildProject({ openDefaultsFor: ['postgres'] });
    try {
      await db.exec(`create role future_role nologin noinherit;
                     grant usage, create on schema public to future_role;`);
      await db.exec(readMigration(LOCKDOWN));
      const rows = await defaultAcl(db);
      expect(rows.map((r) => r.owner)).not.toContain('future_role');
    } finally {
      await db.close();
    }
  }, 180_000);
});

describe('T-6.04 — end state for anon, authenticated and service_role', () => {
  it('both reported owners end with anon/authenticated/PUBLIC revoked', async () => {
    const db = await buildProject({ openDefaultsFor: ['postgres', 'supabase_admin'] });
    try {
      await db.exec(readMigration(LOCKDOWN));
      const rows = await defaultAcl(db);
      expect(nonServerEntries(rows)).toEqual([]);

      // And structurally: only service_role and the owner may appear.
      for (const row of rows) {
        const grantees = [...row.acl.matchAll(/(?:^\{|,)([a-z_]*)=/g)]
          .map((m) => m[1])
          .filter(Boolean);
        for (const g of grantees) {
          expect(['service_role', row.owner], `${row.owner}/${row.objtype} grants to ${g}`).toContain(g);
        }
      }
    } finally {
      await db.close();
    }
  }, 180_000);

  it('service_role keeps exactly the four privileges it needs on a NEW table', async () => {
    const db = await buildProject({ openDefaultsFor: ['postgres', 'supabase_admin'] });
    try {
      await db.exec(readMigration(LOCKDOWN));
      await db.exec(`create table public.t604_new (id int)`);
      const grants = await tableGrants(db, 't604_new');
      expect(grants.service_role).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
      expect(grants.anon).toBeUndefined();
      expect(grants.authenticated).toBeUndefined();
      expect(grants.PUBLIC).toBeUndefined();
    } finally {
      await db.close();
    }
  }, 180_000);

  it('service_role still works end to end after the lockdown', async () => {
    const db = await buildProject({ openDefaultsFor: ['postgres', 'supabase_admin'] });
    try {
      await db.exec(readMigration(LOCKDOWN));
      await db.exec(`set role service_role;`);
      try {
        await db.query(`insert into public.projects (code, title) values ('t604code', 'x')`);
        await db.query(`update public.projects set title = 'y' where code = 't604code'`);
        const r = await db.query<{ title: string }>(
          `select title from public.projects where code = 't604code'`
        );
        expect(r.rows[0].title).toBe('y');
        await db.query(`delete from public.projects where code = 't604code'`);
      } finally {
        await db.exec(`reset role;`);
      }
    } finally {
      await db.close();
    }
  }, 180_000);
});

describe('T-6.04 — the executing role lacks authority', () => {
  /**
   * Build a database where the migration runner is a NON-superuser that OWNS
   * the app tables but is NOT a member of `supabase_admin`, which holds an open
   * default ACL.
   *
   * Owning the tables is required, not incidental: 008 contains
   * `revoke all on table public.projects, ...`, and PostgreSQL refuses that for
   * a non-owner ("must be owner of relation projects", measured). So the
   * realistic way to lack authority is to own the schema's objects while
   * remaining outside `supabase_admin` — exactly the production question.
   */
  async function buildDenied() {
    const db = await PGlite.create();
    await db.exec(`
      create role anon nologin noinherit;
      create role authenticated nologin noinherit;
      create role service_role nologin noinherit bypassrls;
      create role supabase_admin nologin noinherit createrole;
      create role migration_role nologin;
      grant usage, create on schema public to supabase_admin, migration_role;
    `);
    for (const file of fs
      .readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql') && f < '008')
      .sort()) {
      await db.exec(readMigration(file));
    }
    // The migration runner owns the tables it is asked to lock down.
    for (const table of APP_TABLES) {
      await db.exec(`alter table public.${table} owner to migration_role`);
    }
    // It must also own the RPC: 008 re-grants EXECUTE on it to service_role, and
    // granting on a function requires ownership (revoking does not — measured).
    await db.exec(
      `alter function public.update_member_profile(
         uuid, text, text, text, int, jsonb) owner to migration_role`
    );
    await db.exec(`
      grant all on table ${APP_TABLES.map((t) => `public.${t}`).join(', ')}
        to anon, authenticated, service_role;
    `);
    // supabase_admin holds the open default; migration_role is not a member.
    await db.exec(`
      alter default privileges for role supabase_admin in schema public
        grant all on tables to anon, authenticated, service_role;
    `);
    return db;
  }

  it('aborts, names the owner, and explains the required privilege', async () => {
    const db = await buildDenied();
    try {
      await db.exec(`set role migration_role;`);
      let message = '';
      try {
        // The migration opens its own transaction, but a failure inside it
        // still poisons the session. An outer transaction + savepoint lets the
        // test read the error and then unwind cleanly.
        await db.exec(`begin; savepoint sp;`);
        await db.exec(lockdownBody());
        throw new Error('expected the migration to abort, but it committed');
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
        await db.exec(`rollback to savepoint sp; rollback;`);
      } finally {
        await db.exec(`reset role;`);
      }

      expect(message).toMatch(/T-6\.07/);
      expect(message).toContain('supabase_admin'); // names the owner
      expect(message).toMatch(/USAGE/); // explains the required privilege
      expect(message).toMatch(/current_user=migration_role/);
      expect(message).toMatch(/member=false|member=true/); // reports the diagnostic
      // T-6.07: the abort must also report which tier WAS rewritten, so the
      // operator can tell "nothing could be done" from "only this owner is left".
      expect(message).toMatch(/Covered owners already rewritten: \[migration_role\]/);
      // And it must state that an open rule remains, rather than implying success.
      expect(message).toMatch(/keep an open default rule/);
    } finally {
      await db.close();
    }
  }, 180_000);

  it('names a NOINHERIT member as denied too (MEMBER is not the right predicate)', async () => {
    /*
     * A NOINHERIT role that IS a member reports member=true yet PostgreSQL still
     * refuses the statement. If the gate used MEMBER it would pass this role and
     * then fail mid-loop with a bare "permission denied". The message must say
     * member=true so the operator is not misled.
     */
    const db = await buildDenied();
    try {
      // NOINHERIT is what makes membership non-effective.
      await db.exec(`
        alter role migration_role noinherit;
        grant supabase_admin to migration_role;
      `);
      const m = await db.query<{ member: boolean; usage: boolean }>(
        `select pg_has_role('migration_role','supabase_admin','MEMBER') as member,
                pg_has_role('migration_role','supabase_admin','USAGE') as usage`
      );
      expect(m.rows[0], 'precondition: a member without USAGE').toEqual({
        member: true,
        usage: false,
      });

      await db.exec(`set role migration_role;`);
      let message = '';
      try {
        await db.exec(`begin; savepoint sp;`);
        await db.exec(lockdownBody());
        throw new Error('expected an abort');
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
        await db.exec(`rollback to savepoint sp; rollback;`);
      } finally {
        await db.exec(`reset role;`);
      }
      expect(message).toMatch(/T-6\.07/);
      expect(message).toMatch(/member=true/);
      expect(message).toMatch(/USAGE/);
    } finally {
      await db.close();
    }
  }, 180_000);

  it('changes NOTHING when it aborts — the transaction is atomic', async () => {
    const db = await buildDenied();
    try {
      // Snapshot the interesting state before.
      const snapshot = async () => ({
        acl: await defaultAcl(db),
        policyRoles: (
          await db.query<{ roles: string }>(
            `select distinct roles::text as roles from pg_policies where schemaname='public' order by 1`
          )
        ).rows.map((r) => r.roles),
        serviceGrants: (await tableGrants(db, 'projects')).service_role,
      });

      const before = await snapshot();
      // Precondition: the schema is still open.
      expect(before.acl.some((r) => r.owner === 'supabase_admin')).toBe(true);
      expect(before.policyRoles).toContain('{public}');
      expect(before.serviceGrants).toEqual(
        expect.arrayContaining(['TRUNCATE', 'TRIGGER', 'REFERENCES'])
      );

      // Run as the unprivileged-but-owning role. The migration must abort.
      // It opens its own BEGIN, so the abort rolls the whole thing back; the
      // explicit rollback only clears the poisoned session on PGlite.
      await db.exec(`set role migration_role;`);
      let aborted = false;
      try {
        await db.exec(readMigration(LOCKDOWN));
      } catch {
        aborted = true;
      } finally {
        // Clear any half-open/aborted transaction left by the failure.
        await db.exec(`rollback;`);
        await db.exec(`reset role;`);
      }
      expect(aborted, 'the migration must abort when it cannot alter an owner').toBe(true);

      // Snapshot after — identical. Anything else means partial work shipped.
      expect(await snapshot()).toEqual(before);

      // The nine permissive policies are untouched.
      expect((await snapshot()).policyRoles).toContain('{public}');
    } finally {
      await db.close();
    }
  }, 180_000);

  it('succeeds once membership is granted (the failure is exactly the privilege)', async () => {
    const db = await buildDenied();
    try {
      await db.exec(`grant supabase_admin to migration_role;`);
      await db.exec(`set role migration_role;`);
      try {
        await db.exec(lockdownBody());
      } finally {
        await db.exec(`reset role;`);
      }
      const rows = await defaultAcl(db);
      expect(rows.map((r) => r.owner)).toContain('supabase_admin');
      expect(nonServerEntries(rows)).toEqual([]);
    } finally {
      await db.close();
    }
  }, 180_000);

  it('a superuser with NO membership is allowed — that is PostgreSQL authority', async () => {
    /*
     * The gate is `pg_has_role(current_user, owner, 'MEMBER')`, and PostgreSQL
     * reports that as true for a superuser even without an explicit GRANT
     * (measured). So a superuser migration role is not blocked, and the
     * explicit failure above only fires for a genuinely unprivileged runner.
     */
    const db = await PGlite.create();
    try {
      await db.exec(`
        create role anon nologin noinherit;
        create role authenticated nologin noinherit;
        create role service_role nologin noinherit bypassrls;
        create role supabase_admin nologin noinherit createrole;
        create role migrator nologin noinherit superuser;
        grant usage, create on schema public to supabase_admin, migrator;
      `);
      for (const file of fs
        .readdirSync(MIGRATIONS)
        .filter((f) => f.endsWith('.sql') && f < '008')
        .sort()) {
        await db.exec(readMigration(file));
      }
      await db.exec(`
        alter default privileges for role supabase_admin in schema public
          grant all on tables to anon, authenticated, service_role;
      `);

      const member = await db.query<{ m: boolean }>(
        `select pg_has_role('migrator', 'supabase_admin', 'MEMBER') as m`
      );
      expect(member.rows[0].m, 'a superuser counts as MEMBER').toBe(true);

      await db.exec(`set role migrator;`);
      try {
        await db.exec(lockdownBody());
      } finally {
        await db.exec(`reset role;`);
      }
      const rows = await defaultAcl(db);
      expect(nonServerEntries(rows)).toEqual([]);
    } finally {
      await db.close();
    }
  }, 180_000);

  it('the old silent-skip behaviour would have passed 5f — which is why it is gone', async () => {
    /*
     * Justification for turning the skip into an exception. If an owner is
     * skipped and its default ACL grants service_role TRUNCATE/TRIGGER/
     * REFERENCES but nothing to anon/authenticated, assertion 5f counts 0 and
     * the migration would commit an un-least-privileged schema.
     */
    const db = await PGlite.create();
    try {
      await db.exec(`
        create role anon nologin;
        create role authenticated nologin;
        create role service_role nologin bypassrls;
        create role supabase_admin nologin createrole;
        alter default privileges for role supabase_admin in schema public
          grant all on tables to service_role;  -- extras, but nothing for anon
      `);
      const { rows } = await db.query<{ n: number }>(
        `select count(*)::int as n
           from pg_catalog.pg_default_acl d
           cross join lateral aclexplode(d.defaclacl) a
          where d.defaclnamespace = 'public'::regnamespace
            and a.grantee <> d.defaclrole
            and (a.grantee = 0
                 or (select rolname from pg_catalog.pg_roles r where r.oid = a.grantee)
                    in ('anon', 'authenticated'))`
      );
      expect(rows[0].n, '5f cannot see a service_role-only leftover').toBe(0);
    } finally {
      await db.close();
    }
  }, 90_000);
});
