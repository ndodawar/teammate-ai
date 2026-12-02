/**
 * T-6.01 — a real Postgres for RLS tests.
 *
 * WHY THIS EXISTS
 * ---------------
 * The only database reachable from this checkout is the production project
 * (SUPABASE_URL in .env.local). Migration 008 must never be applied there by a
 * test, and `supabase start` cannot run (no Docker/Podman on the machine), so
 * `supabase db reset` is not available either. Without a local Postgres the
 * honest result would be "TIDAK DAPAT DIVERIFIKASI" for every access assertion.
 *
 * PGlite is PostgreSQL compiled to WASM. It is the real Postgres planner and
 * RLS machinery (not a mock), it runs offline, and it is throwaway, so RLS
 * behaviour can be measured instead of assumed.
 *
 * WHAT IS FIDELIFIED AND WHAT IS NOT
 * ----------------------------------
 * Applied verbatim, in order, from supabase/migrations/:
 *   001_initial_schema.sql            (tables, RLS enable, 8 permissive policies)
 *   002_add_deadline.sql
 *   003_member_profile_fr03.sql       (member_skills + 9th permissive policy)
 *   004_member_capacity_not_null.sql
 *   005_atomic_update_member_profile.sql
 *   006_restrict_member_profile_rpc.sql
 *   007_task_management_fr04.sql
 *   008_lock_down_rls_public_policies.sql  (the change under test)
 *
 * Substituted, because PGlite has no third-party extensions:
 *   - `vector(768)` -> `double precision[]`. Only the type name differs; no
 *     policy or grant in this schema mentions the embedding column, so RLS
 *     behaviour is identical.
 *   - `create extension if not exists "uuid-ossp"` -> removed; `uuid_generate_v4`
 *     is aliased to `gen_random_uuid`, which ships in Postgres core here.
 *   - `public` schema prepended to the table list so the migrations' unqualified
 *     names resolve exactly as they do on Supabase.
 *
 * Created before the migrations and NOT part of the repo schema:
 *   - roles anon / authenticated / service_role. On Supabase these are managed
 *     roles; locally they must exist before the migrations reference them.
 *     service_role is created with BYPASSRLS, matching Supabase, because that
 *     fact is what makes the server path work and is therefore worth testing
 *     rather than assuming.
 *   - the PostgREST-style default grants (`grant all on table ... to anon,
 *     authenticated, service_role` plus `alter default privileges`), which is
 *     how a real Supabase project hands every new table in `public` to those
 *     three roles. Without this the "anon can write" gap would not reproduce,
 *     and migration 008's revokes would be untested.
 *
 * Not fidelified: Supabase's gateway (Kong), PostgREST itself, and Supabase
 * Auth. Those are covered by a separate, read-only production probe
 * (test/security/anon-api-surface.probe.test.ts) that never writes.
 */
import fs from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';

export const APP_TABLES = [
  'projects',
  'members',
  'member_skills',
  'tasks',
  'recommendations',
  'assignments',
  'events',
  'embedding_cache',
  'ai_runs',
] as const;

export type AppTable = (typeof APP_TABLES)[number];

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'supabase/migrations');

/** Migration 008 is the change under test; callers decide whether to apply it. */
export const LOCKDOWN_MIGRATION = '008_lock_down_rls_public_policies.sql';

export function migrationFiles(includeLockdown: boolean): string[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .filter((f) => includeLockdown || f !== LOCKDOWN_MIGRATION)
    .sort();
}

/**
 * Rewrite the few constructs PGlite cannot resolve, and nothing else. Every
 * substitution is listed in the header comment above.
 */
export function portSqlForPglite(sql: string): string {
  return sql
    .replace(/create extension if not exists "uuid-ossp";/gi, '')
    .replace(/create extension if not exists pgcrypto;?/gi, '')
    .replace(/\bvector\(768\)/gi, 'double precision[]')
    .replace(/\buuid_generate_v4\(\)/gi, 'gen_random_uuid()');
}

export interface TestDatabase {
  db: PGlite;
  /** Run `sql` as `role`, exactly as PostgREST would set it for that JWT. */
  as<T = Record<string, unknown>>(role: string, sql: string, params?: unknown[]): Promise<T[]>;
  /** `as()`, but returns the error text instead of throwing. */
  tryAs(role: string, sql: string, params?: unknown[]): Promise<{ ok: boolean; error?: string; rows?: unknown[] }>;
  close(): Promise<void>;
}

export async function createTestDatabase(options: { includeLockdown: boolean }): Promise<TestDatabase> {
  const db = await PGlite.create();

  // Supabase-managed roles. service_role bypasses RLS, as on Supabase.
  await db.exec(`
    create role anon nologin noinherit;
    create role authenticated nologin noinherit;
    create role service_role nologin noinherit bypassrls;
    create schema if not exists public;
    create schema if not exists auth;
    grant usage on schema public to anon, authenticated, service_role;
  `);

  // PostgREST-style defaults for anything created in `public` from here on.
  await db.exec(`
    alter default privileges in schema public
      grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public
      grant all on sequences to anon, authenticated, service_role;
  `);

  for (const file of migrationFiles(options.includeLockdown)) {
    const raw = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const sql = portSqlForPglite(raw);
    try {
      await db.exec(sql);
    } catch (error) {
      throw new Error(
        `T-6.01 harness: migration ${file} failed on PGlite.\n` +
          `This is a harness limitation until proven otherwise — do not "fix" it by ` +
          `weakening the migration.\n\n${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  const as = async <T = Record<string, unknown>>(role: string, sql: string, params?: unknown[]) => {
    if (!/^(anon|authenticated|service_role|postgres)$/.test(role)) {
      throw new Error(`harness: refusing to SET ROLE ${role}`);
    }
    await db.exec(`set role ${role};`);
    try {
      const result = await db.query<T>(sql, params);
      return result.rows as T[];
    } finally {
      await db.exec('reset role;');
    }
  };

  return {
    db,
    as,
    async tryAs(role, sql, params) {
      try {
        return { ok: true, rows: await as(role, sql, params) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    async close() {
      await db.close();
    },
  };
}

/** Insert a project and return its id, as the server would. */
export async function seedProject(
  t: TestDatabase,
  opts: { code: string; title: string }
): Promise<string> {
  const rows = await t.as<{ id: string }>(
    'service_role',
    `insert into public.projects (code, title) values ($1, $2) returning id`,
    [opts.code, opts.title]
  );
  return rows[0].id;
}

export async function seedMember(
  t: TestDatabase,
  opts: { projectId: string; name: string; capacity?: number }
): Promise<string> {
  const rows = await t.as<{ id: string }>(
    'service_role',
    `insert into public.members (project_id, name, capacity) values ($1, $2, $3) returning id`,
    [opts.projectId, opts.name, opts.capacity ?? 40]
  );
  return rows[0].id;
}

export async function seedTask(
  t: TestDatabase,
  opts: { projectId: string; title: string }
): Promise<string> {
  const rows = await t.as<{ id: string }>(
    'service_role',
    `insert into public.tasks (project_id, title, estimated_hours) values ($1, $2, $3) returning id`,
    [opts.projectId, opts.title, 4]
  );
  return rows[0].id;
}
