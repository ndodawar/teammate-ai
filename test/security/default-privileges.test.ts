/**
 * T-6.02 — R7 (default privileges) and R8 (service_role excess privileges).
 *
 * R7 asks a question a "does migration 008 run" test cannot answer: does a table
 * created AFTER the lockdown still hand itself to anon? It does, unless
 * `pg_default_acl` is changed, because a new table's grants come from the
 * *creating role's* defaults, not from any GRANT on an existing table.
 *
 * The trap this file exists to pin down: `alter default privileges` applies to
 * one owner role. A role that creates its own table does not inherit another
 * role's defaults. So the test creates a table as a second role and asserts the
 * outcome — not just that the statement was issued.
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

function lockdownWithoutTransaction(): string {
  return readMigration('008_lock_down_rls_public_policies.sql')
    .replace(/^\s*begin\s*;/i, '')
    .replace(/^\s*commit\s*;\s*$/im, '');
}

interface Grants {
  [grantee: string]: string[];
}

async function tableGrants(db: PGlite, table: string): Promise<Grants> {
  const { rows } = await db.query<{ grantee: string; privilege_type: string }>(
    `select grantee, privilege_type from information_schema.role_table_grants
      where table_schema = 'public' and table_name = $1
      order by grantee, privilege_type`,
    [table]
  );
  const out: Grants = {};
  for (const r of rows) (out[r.grantee] ??= []).push(r.privilege_type);
  return out;
}

async function defaultAcl(db: PGlite): Promise<Array<{ owner: string; objtype: string; acl: string }>> {
  const { rows } = await db.query<{ owner: string; objtype: string; acl: string }>(
    `select pg_get_userbyid(defaclrole) as owner, defaclobjtype as objtype, defaclacl::text as acl
       from pg_default_acl
      where defaclnamespace = 'public'::regnamespace
      order by owner, objtype`
  );
  return rows;
}

/**
 * A Supabase project in the shape that matters for R7: migrations run as one
 * role, and a second role with CREATE on `public` exists and can make tables.
 * The bootstrap grants are applied explicitly, as Supabase does.
 */
async function buildProject(): Promise<PGlite> {
  const db = await PGlite.create();
  await db.exec(`
    create role anon nologin noinherit;
    create role authenticated nologin noinherit;
    create role service_role nologin noinherit bypassrls;
    create role migrator nologin noinherit;
    grant usage, create on schema public to migrator;
  `);

  for (const file of fs
    .readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith('.sql') && f < '008')
    .sort()) {
    await db.exec(readMigration(file));
  }

  const tables = APP_TABLES.map((t) => `public.${t}`).join(',\n      ');
  await db.exec(`
    alter default privileges in schema public
      grant all on tables to anon, authenticated, service_role;
    grant all on table
      ${tables}
    to anon, authenticated, service_role;
  `);
  return db;
}

describe('R7 — a table created after the lockdown', () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await buildProject();
    await db.exec(lockdownWithoutTransaction());
  }, 180_000);

  afterAll(async () => {
    await db?.close();
  });

  it('precondition: before 008, a new table was handed to anon by default', async () => {
    // Rebuilt in a throwaway database so the main one stays locked down.
    const before = await buildProject();
    try {
      await before.exec(`create table public.t602_before (id int)`);
      const grants = await tableGrants(before, 't602_before');
      expect(grants.anon).toContain('SELECT');
      expect(grants.authenticated).toContain('DELETE');
    } finally {
      await before.close();
    }
  }, 120_000);

  it('a table created by the migration role after 008 grants anon nothing', async () => {
    await db.exec(`create table public.t602_owner_table (id int)`);

    const grants = await tableGrants(db, 't602_owner_table');
    expect(grants.anon).toBeUndefined();
    expect(grants.authenticated).toBeUndefined();
    expect(grants.PUBLIC).toBeUndefined();
    // the owner keeps its own rights, so the table is still usable by DDL
    expect(grants.postgres).toHaveLength(7);

    await db.exec(`drop table public.t602_owner_table`);
  });

  it('a table created by a DIFFERENT role does not inherit postgres defaults', async () => {
    /*
     * This is the trap the task warned about, asserted as a fact rather than
     * assumed. `alter default privileges` was set for postgres, not for
     * `migrator`. A table migrator creates therefore does NOT get
     * service_role's grant — R7 is only closed for owners the migration could
     * set defaults for.
     *
     * What matters for security is the direction of the failure: migrator's
     * table gets NO anon/authenticated grant, because 008 revoked the open
     * bootstrap default for the roles it covers and migrator never had one.
     */
    await db.exec(`set role migrator;`);
    await db.query(`create table public.t602_migrator_table (id int);`);
    await db.exec(`reset role;`);

    const grants = await tableGrants(db, 't602_migrator_table');
    expect(grants.anon, 'anon must never inherit access through a third-party role').toBeUndefined();
    expect(grants.authenticated).toBeUndefined();
    // and the honest other half: service_role has no grant from migrator's
    // defaults, so this table needs the step-3b sweep before the server can use it
    expect(grants.service_role).toBeUndefined();

    await db.exec(`drop table public.t602_migrator_table`);
  });

  it('re-running 008 gives the server access to that table too', async () => {
    await db.exec(`set role migrator;`);
    await db.query(`create table public.t602_migrator_table (id int);`);
    await db.exec(`reset role;`);

    await db.exec(lockdownWithoutTransaction());

    const grants = await tableGrants(db, 't602_migrator_table');
    expect(grants.anon).toBeUndefined();
    expect(grants.authenticated).toBeUndefined();
    expect(grants.service_role).toEqual(expect.arrayContaining(['SELECT', 'INSERT', 'UPDATE', 'DELETE']));

    await db.exec(`drop table public.t602_migrator_table`);
  });

  it('no default privilege row grants a non-server role anything', async () => {
    const rows = await defaultAcl(db);
    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows) {
      // acl entries look like `grantee=privs/owner`; a bare `=` prefix is PUBLIC
      expect(row.acl, `${row.owner}/${row.objtype}`).not.toMatch(/(^\{|,)(anon|authenticated)=/);
      expect(row.acl, `${row.owner}/${row.objtype} must not grant PUBLIC`).not.toMatch(/(^\{|,)=/);
    }
  });

  it('sequences created later also stay closed', async () => {
    await db.exec(`create sequence public.t602_seq`);
    const { rows } = await db.query<{ grantee: string; privilege_type: string }>(
      `select grantee, privilege_type from information_schema.role_usage_grants
        where object_schema = 'public' and object_name = 't602_seq'`
    );
    const grantees = rows.map((r) => r.grantee);
    expect(grantees).not.toContain('anon');
    expect(grantees).not.toContain('authenticated');
    expect(grantees).not.toContain('PUBLIC');

    await db.exec(`drop sequence public.t602_seq`);
  });
});

describe('R8 — service_role holds only what the server uses', () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await buildProject();
    await db.exec(lockdownWithoutTransaction());
  }, 180_000);

  afterAll(async () => {
    await db?.close();
  });

  it('keeps SELECT/INSERT/UPDATE/DELETE on all nine tables', async () => {
    for (const table of APP_TABLES) {
      const grants = await tableGrants(db, table);
      expect(grants.service_role, table).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
    }
  });

  it('no longer holds TRUNCATE, TRIGGER or REFERENCES', async () => {
    for (const table of APP_TABLES) {
      const grants = await tableGrants(db, table);
      expect(grants.service_role, table).not.toContain('TRUNCATE');
      expect(grants.service_role, table).not.toContain('TRIGGER');
      expect(grants.service_role, table).not.toContain('REFERENCES');
    }
  });

  it('the owner keeps full rights, so migrations can still run DDL', async () => {
    for (const table of APP_TABLES) {
      const grants = await tableGrants(db, table);
      expect(grants.postgres, table).toEqual([
        'DELETE',
        'INSERT',
        'REFERENCES',
        'SELECT',
        'TRIGGER',
        'TRUNCATE',
        'UPDATE',
      ]);
    }
  });

  it('service_role can no longer TRUNCATE — the revoked right is really gone', async () => {
    // Same db, but as service_role. The refusal aborts the transaction, which
    // would poison every later test, so it runs inside a savepoint that is
    // rolled back either way. The privilege check fires before any row moves.
    await db.exec(`begin; set role service_role; savepoint sp;`);
    try {
      await expect(db.query(`truncate public.projects`)).rejects.toThrow(/permission denied/i);
    } finally {
      await db.exec(`rollback to savepoint sp; reset role; rollback;`);
    }

    // and nothing was removed, so the refusal was not a destructive no-op
    const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from public.projects`);
    expect(rows[0].n).toBe(0);
  });

  it('service_role can still do every operation the app performs', async () => {
    await db.exec(`set role service_role;`);
    try {
      await db.query(`insert into public.projects (code, title) values ($1, 'r8')`, ['ab'.repeat(12)]);
      await db.query(`select id from public.projects where code = $1`, ['ab'.repeat(12)]);
      await db.query(`update public.projects set title = 'r8b' where code = $1`, ['ab'.repeat(12)]);
      await db.query(`delete from public.projects where code = $1`, ['ab'.repeat(12)]);
    } finally {
      await db.exec(`reset role;`);
    }
  });

  it('the revoke is load-bearing: without it, TRUNCATE/TRIGGER/REFERENCES return', async () => {
    /*
     * A test that only asserts "service_role lacks TRUNCATE" could pass on a
     * schema where it never had it. This one removes every revoke of those
     * three privileges from 008 — both the explicit one and the sweep's — and
     * shows they come back. That makes the assertion above demonstrably about
     * this migration's revoke.
     */
    const sql = readMigration('008_lock_down_rls_public_policies.sql');
    expect(sql, 'the explicit R8 revoke must exist').toMatch(
      /revoke truncate, trigger, references on table[\s\S]*?from service_role;/
    );
    expect(sql, 'the sweep must revoke them too').toMatch(
      /revoke truncate, trigger, references on table public\.%I from service_role/
    );

    const stripped = lockdownWithoutTransaction()
      .replace(/revoke truncate, trigger, references on table[\s\S]*?from service_role;/g, '')
      .replace(/revoke truncate, trigger, references on table public\.%I from service_role/g, '');

    const bare = await buildProject();
    try {
      await bare.exec(stripped);
      const grants = await tableGrants(bare, 'projects');
      expect(grants.service_role).toEqual(
        expect.arrayContaining(['TRUNCATE', 'TRIGGER', 'REFERENCES', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'])
      );
    } finally {
      await bare.close();
    }
  }, 180_000);
});
