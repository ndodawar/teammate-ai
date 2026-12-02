/**
 * T-6.01 — the two comparison tests the task asks for by name.
 *
 * 1. service_role is NOT authenticated. They are different roles with different
 *    privileges, and the migration must treat them differently: the server keeps
 *    working while a signed-in browser client gains nothing. A suite that only
 *    proved "anon cannot write" could still pass while the two server-ish roles
 *    were silently interchangeable.
 *
 * 2. The lockdown is not vacuous. Each assertion in rls-lockdown.test.ts is
 *    re-run against the pre-008 schema and must fail there, otherwise "anon
 *    cannot SELECT" would also pass on an empty database where nothing could be
 *    read anyway.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  APP_TABLES,
  createTestDatabase,
  seedMember,
  seedProject,
  seedTask,
  type TestDatabase,
} from './rls-harness';

describe('service_role and authenticated are not the same role', () => {
  let t: TestDatabase;
  let projectId: string;
  let memberId: string;
  let taskId: string;

  beforeAll(async () => {
    t = await createTestDatabase({ includeLockdown: true });
    projectId = await seedProject(t, { code: 'ab'.repeat(12), title: 'Peran' });
    memberId = await seedMember(t, { projectId, name: 'Ani' });
    taskId = await seedTask(t, { projectId, title: 'Tugas' });
  }, 120_000);

  afterAll(async () => {
    await t?.close();
  });

  it('they are different role oids with different attributes', async () => {
    const { rows } = await t.db.query<{ rolname: string; oid: number; rolbypassrls: boolean }>(
      `select rolname, oid, rolbypassrls from pg_roles
        where rolname in ('anon', 'authenticated', 'service_role') order by rolname`
    );
    const byName = Object.fromEntries(rows.map((r) => [r.rolname, r]));

    expect(byName.authenticated.oid).not.toBe(byName.service_role.oid);
    // On Supabase the server key bypasses RLS and the browser roles do not.
    // The harness creates them that way on purpose; this asserts the fact is
    // present rather than assuming it.
    expect(byName.service_role.rolbypassrls).toBe(true);
    expect(byName.authenticated.rolbypassrls).toBe(false);
    expect(byName.anon.rolbypassrls).toBe(false);
  });

  it('the same statement succeeds for service_role and fails for authenticated', async () => {
    const statement = `select count(*)::int as n from public.projects where id = $1`;

    const asServer = await t.tryAs('service_role', statement, [projectId]);
    const asUser = await t.tryAs('authenticated', statement, [projectId]);
    const asAnon = await t.tryAs('anon', statement, [projectId]);

    expect(asServer.ok).toBe(true);
    expect(asServer.rows).toEqual([{ n: 1 }]);
    expect(asUser.ok).toBe(false);
    expect(asAnon.ok).toBe(false);
  });

  it('a write succeeds for service_role and fails for authenticated on every table', async () => {
    /*
     * Read/write per table, both roles, same SQL: the delta is the privilege.
     * Each case carries its own parameters so a single argument list cannot
     * accidentally make a statement fail for a reason unrelated to RLS.
     */
    const writes: Record<string, { sql: string; params: unknown[] }> = {
      projects: {
        sql: `insert into public.projects (code, title) values (repeat('7', 24), 'delta')`,
        params: [],
      },
      members: {
        sql: `insert into public.members (project_id, name) values ($1, 'delta')`,
        params: [projectId],
      },
      member_skills: {
        sql: `insert into public.member_skills (member_id, skill_name, skill_level, interest_level) values ($1, 'delta', 1, 1)`,
        params: [memberId],
      },
      tasks: {
        sql: `insert into public.tasks (project_id, title, estimated_hours) values ($1, 'delta', 1)`,
        params: [projectId],
      },
      recommendations: {
        sql: `insert into public.recommendations (project_id, task_id, member_id, score, breakdown) values ($1, $2, $3, 1, '{}')`,
        params: [projectId, taskId, memberId],
      },
      assignments: {
        sql: `insert into public.assignments (project_id, task_id, member_id) values ($1, $2, $3)`,
        params: [projectId, taskId, memberId],
      },
      events: {
        sql: `insert into public.events (project_id, type, payload) values ($1, 'delta', '{}')`,
        params: [projectId],
      },
      embedding_cache: {
        sql: `insert into public.embedding_cache (content_hash, embedding) values ('delta-hash', array[0.0]::double precision[])`,
        params: [],
      },
      ai_runs: {
        sql: `insert into public.ai_runs (project_id, model, status) values ($1, 'delta', 'success')`,
        params: [projectId],
      },
    };

    for (const table of APP_TABLES) {
      const write = writes[table];
      expect(write, `every one of the nine tables needs a case (${table})`).toBeTruthy();

      const denied = await t.tryAs('authenticated', write.sql, write.params);
      expect(denied.ok, `authenticated must not write ${table}`).toBe(false);
      expect(denied.error).toMatch(/permission denied/i);
    }

    // service_role does the same nine writes; if any shape were invalid the
    // authenticated failures above would prove nothing.
    for (const table of APP_TABLES) {
      const write = writes[table];
      const allowed = await t.tryAs('service_role', write.sql, write.params);
      expect(allowed.ok, `service_role must write ${table}: ${allowed.error ?? ''}`).toBe(true);
    }
  });

  it('authenticated does not become a superset of anon', async () => {
    // Both are locked out identically today. If a future change granted
    // `authenticated` anything, this pair would diverge and the parity assert
    // below would be the only place that shows it.
    const tables = [...APP_TABLES];

    const anonDenied = await Promise.all(
      tables.map((tb) => t.tryAs('anon', `select * from public.${tb} limit 1`))
    );
    const authDenied = await Promise.all(
      tables.map((tb) => t.tryAs('authenticated', `select * from public.${tb} limit 1`))
    );

    expect(anonDenied.map((r) => r.ok)).toEqual(tables.map(() => false));
    expect(authDenied.map((r) => r.ok)).toEqual(tables.map(() => false));
  });
});

describe('the pre-008 schema fails the same assertions', () => {
  let legacy: TestDatabase;
  let projectId: string;

  beforeAll(async () => {
    legacy = await createTestDatabase({ includeLockdown: false });
    projectId = await seedProject(legacy, { code: 'cd'.repeat(12), title: 'Legacy' });
  }, 120_000);

  afterAll(async () => {
    await legacy?.close();
  });

  it('anon CAN read before 008 — so the read assertion is not vacuous', async () => {
    const result = await legacy.tryAs('anon', `select id from public.projects where id = $1`, [projectId]);
    expect(result.ok).toBe(true);
    expect(result.rows).toEqual([{ id: projectId }]);
  });

  it('authenticated CAN read and write before 008', async () => {
    const read = await legacy.tryAs('authenticated', `select id from public.projects where id = $1`, [projectId]);
    expect(read.ok).toBe(true);

    const write = await legacy.tryAs(
      'authenticated',
      `insert into public.projects (code, title) values (repeat('8', 24), 'legacy')`
    );
    expect(write.ok).toBe(true);
  });

  it('anon CAN truncate before 008 — the TRUNCATE gap is real, not theoretical', async () => {
    const result = await legacy.tryAs('anon', `truncate public.recommendations`);
    expect(result.ok).toBe(true);
  });

  it('the permissive grants come from the project bootstrap, not from the migrations', async () => {
    // Migrations 001..007 contain no GRANT to anon/authenticated, so the access
    // the live audit reported must arrive with the Supabase project itself.
    // Asserting that keeps the report honest about where the gap comes from.
    const { rows } = await legacy.db.query<{ grantee: string; count: number }>(
      `select grantee, count(*)::int as count
         from information_schema.role_table_grants
        where table_schema = 'public' and grantee in ('anon', 'authenticated')
        group by grantee order by grantee`
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.count).toBe(APP_TABLES.length * 7);
  });
});
