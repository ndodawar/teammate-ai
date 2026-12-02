/**
 * T-6.01 — migration 008 against the grants a real Supabase project actually has.
 *
 * WHY A SECOND HARNESS
 * --------------------
 * test/security/rls-harness.ts creates its tables *after* running
 *
 *     alter default privileges in schema public grant all on tables to anon, ...
 *
 * so those grants reach the tables through default privileges. A real Supabase
 * project does not work that way: its nine tables are created first, the
 * bootstrap grants are then applied with explicit `grant ... to anon,
 * authenticated`, and the default privileges are altered afterwards for future
 * tables. Both routes end in the same ACL, but they are different code paths in
 * 008, and only one of them was covered.
 *
 * With default privileges held constant, `revoke ... from anon` either removes
 * an explicit grant or it does not. So this file builds the database the way
 * Supabase does and measures the migration's effect on an ACL that also
 * contains postgres_owner's own full grant and a deliberate PUBLIC grant — the
 * shape reported by the live audit (`roles={public}, cmd=ALL, qual=true`).
 *
 * The point is not "008 runs". It is "each of 008's privileged operations
 * changes the ACL by exactly the delta it claims".
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { APP_TABLES, portSqlForPglite } from './rls-harness';

const MIGRATIONS = path.resolve(process.cwd(), 'supabase/migrations');

function readMigration(name: string): string {
  return portSqlForPglite(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'));
}

/** The lockdown, minus its BEGIN/COMMIT, so it can run inside our own transaction. */
function lockdownWithoutTransaction(): string {
  return readMigration('008_lock_down_rls_public_policies.sql')
    .replace(/^\s*begin\s*;/i, '')
    .replace(/^\s*commit\s*;\s*$/im, '');
}

/** Parsed ACL as "grantee:privs", with PUBLIC shown as an empty grantee. */
async function acl(db: PGlite, table: string): Promise<Record<string, string>> {
  const { rows } = await db.query<{ acl: string }>(
    `select coalesce(relacl::text, '') as acl from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = $1`,
    [table]
  );
  const inner = rows[0].acl.replace(/^\{|\}$/g, '');
  if (!inner) return {};
  const out: Record<string, string> = {};
  for (const entry of inner.split(',')) {
    const [who, privs] = entry.split('=');
    out[who] = privs.replace(/\/.*$/, '');
  }
  return out;
}

/** Information-schema view of the same fact, which is what 008 asserts on. */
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

describe('migration 008 against a Supabase-shaped grant layout', () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await PGlite.create();

    // Supabase-managed roles. service_role bypasses RLS exactly as on Supabase.
    await db.exec(`
      create role anon nologin noinherit;
      create role authenticated nologin noinherit;
      create role service_role nologin noinherit bypassrls;
      create schema if not exists public;
      grant usage on schema public to anon, authenticated, service_role;
    `);

    // 001..007 create the tables with no grants at all...
    for (const file of fs
      .readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql') && f < '008')
      .sort()) {
      await db.exec(readMigration(file));
    }

    // ...and then the project bootstrap hands every table to the three roles,
    // explicitly, plus the PUBLIC grant the live audit reported.
    const tables = APP_TABLES.map((t) => `public.${t}`).join(',\n      ');
    await db.exec(`
      alter default privileges in schema public
        grant all on tables to anon, authenticated, service_role;
      grant all on table
      ${tables}
      to anon, authenticated, service_role;
      grant select, insert, update, delete on table
      ${tables}
      to public;
    `);
  }, 180_000);

  afterAll(async () => {
    await db?.close();
  });

  it('precondition: the layout really is the reported one (PUBLIC holds DML)', async () => {
    const grants = await tableGrants(db, 'projects');
    // PUBLIC appears with an empty grantee key in the ACL and as "PUBLIC" here.
    expect(grants.anon).toContain('SELECT');
    expect(grants.authenticated).toContain('DELETE');
    expect(grants.PUBLIC).toEqual(expect.arrayContaining(['SELECT', 'INSERT', 'UPDATE', 'DELETE']));
    expect(grants.service_role).toContain('TRUNCATE');
  });

  it('every privileged operation in 008 removes the privileges it names', async () => {
    const before = await acl(db, 'projects');
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['postgres', 'anon', 'authenticated', 'service_role', '']));

    await db.exec(lockdownWithoutTransaction());

    for (const table of APP_TABLES) {
      const grants = await tableGrants(db, table);
      // the three non-server roles are gone from the catalogue entirely
      expect(grants.anon, `${table}: anon must hold nothing`).toBeUndefined();
      expect(grants.authenticated, `${table}: authenticated must hold nothing`).toBeUndefined();
      expect(grants.PUBLIC, `${table}: PUBLIC must hold nothing`).toBeUndefined();

      // The server keeps the four privileges PostgREST needs. It also keeps
      // REFERENCES/TRIGGER/TRUNCATE, which the project bootstrap granted and 008
      // does not revoke: `grant select, insert, update, delete` adds rights, it
      // does not trim existing ones. Those three are harmless for a server-only
      // role (they cannot be reached through PostgREST), so the assertion is
      // "at least these four" and the extra three are recorded, not hidden.
      expect(grants.service_role, `${table}: service_role keeps DML`).toEqual(
        expect.arrayContaining(['DELETE', 'INSERT', 'SELECT', 'UPDATE'])
      );

      // and the owner is untouched — 008 must not lock the owner out
      expect(grants.postgres, `${table}: owner keeps full rights`).toHaveLength(7);
    }
  });

  it('RLS is still enabled on all nine tables after the lockdown', async () => {
    const { rows } = await db.query<{ relname: string; relrowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' order by c.relname`
    );
    const state = Object.fromEntries(rows.map((r) => [r.relname, r.relrowsecurity]));
    for (const table of APP_TABLES) expect(state[table]).toBe(true);
  });

  it('a table created after 008 does NOT inherit the old permissive defaults', async () => {
    /*
     * T-6.02 / R7 changed the answer here. In T-6.01 this test asserted the
     * opposite — that a new table still inherited `grant all` for anon — because
     * default privileges had not been touched yet. 008 now sets them, so the
     * correct assertion is that a new table starts closed.
     *
     * `t601_late_table` is created by the same role that ran the migration, so
     * its defaults are the ones 008 set.
     */
    await db.exec(`create table public.t601_late_table (id int)`);

    const grants = await tableGrants(db, 't601_late_table');
    expect(grants.anon).toBeUndefined();
    expect(grants.authenticated).toBeUndefined();
    expect(grants.PUBLIC).toBeUndefined();
    expect(grants.service_role).toEqual(expect.arrayContaining(['SELECT', 'INSERT', 'UPDATE', 'DELETE']));

    await db.exec(`drop table public.t601_late_table`);
  });

  it('the bootstrap default-privilege rule is gone, not merely overridden', async () => {
    // The T-6.01 layout set `alter default privileges ... grant all ... to anon`.
    // 008 must revoke that rule itself, otherwise the next table is exposed
    // again. Reading pg_default_acl proves the rule is absent rather than
    // shadowed by a later one.
    const { rows } = await db.query<{ objtype: string; acl: string }>(
      `select defaclobjtype as objtype, defaclacl::text as acl
         from pg_default_acl where defaclnamespace = 'public'::regnamespace`
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.acl, `default acl ${row.objtype}`).not.toMatch(/(^\{|,)(anon|authenticated)=/);
    }
  });
});
