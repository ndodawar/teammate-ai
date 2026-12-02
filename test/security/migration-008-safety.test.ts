/**
 * T-6.01 — migration 008 safety properties.
 *
 * Three things that a "policies moved" diff cannot show:
 *   1. Idempotency: running 008 twice must not fail. Migration runners retry,
 *      and `supabase db push` can be re-run after a partial deploy.
 *   2. The DOWN block in 008 is syntactically valid and actually reverses the
 *      change (it re-opens the gap, which is the documented point).
 *   3. Applying 008 does not modify or lose user rows.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  createTestDatabase,
  portSqlForPglite,
  seedMember,
  seedProject,
  seedTask,
  type TestDatabase,
} from './rls-harness';

const LOCKDOWN_SQL = portSqlForPglite(
  fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/008_lock_down_rls_public_policies.sql'),
    'utf8'
  )
);

/** Extract the DOWN block: the commented-out SQL lines after its marker. */
function extractDownBlock(sql: string): string {
  const marker = sql.indexOf('-- DOWN (rollback)');
  if (marker === -1) throw new Error('DOWN marker not found');
  const lines = sql.slice(marker).split('\n').slice(1); // drop the marker line
  const body: string[] = [];
  let started = false;
  for (const raw of lines) {
    const line = raw.replace(/^--\s?/, '');
    // The block is `-- <sql>` lines. It starts at `begin;` and ends at the last
    // `commit;`; anything outside that belongs to prose.
    if (/^\s*begin\s*;/i.test(line)) started = true;
    if (!started) continue;
    body.push(line);
    if (/^\s*commit\s*;/i.test(line)) break;
  }
  return body.join('\n');
}

describe('migration 008 safety', () => {
  let legacy: TestDatabase;

  beforeAll(async () => {
    legacy = await createTestDatabase({ includeLockdown: false });
  }, 120_000);

  afterAll(async () => {
    await legacy?.close();
  });

  it('leaves existing rows untouched', async () => {
    const code = 'cc'.repeat(12);
    const pid = await seedProject(legacy, { code, title: 'Punya Pengguna' });
    const mid = await seedMember(legacy, { projectId: pid, name: 'Sari', capacity: 22 });
    const tid = await seedTask(legacy, { projectId: pid, title: 'Tugas Pengguna' });
    await legacy.as(
      'service_role',
      `insert into public.events (project_id, type, payload) values ($1, 'recommendation_created', '{"n":7}'::jsonb)`,
      [pid]
    );

    const before = await legacy.db.query(
      `select (select count(*) from public.projects)::int as p,
              (select count(*) from public.members)::int as m,
              (select count(*) from public.tasks)::int as t,
              (select count(*) from public.events)::int as e`
    );

    await legacy.db.exec(LOCKDOWN_SQL);

    const after = await legacy.db.query(
      `select (select count(*) from public.projects)::int as p,
              (select count(*) from public.members)::int as m,
              (select count(*) from public.tasks)::int as t,
              (select count(*) from public.events)::int as e`
    );
    expect(after.rows[0]).toEqual(before.rows[0]);

    // content, not just counts
    const member = await legacy.as<{ name: string; capacity: number }>(
      'service_role',
      `select name, capacity from public.members where id = $1`,
      [mid]
    );
    expect(member[0]).toEqual({ name: 'Sari', capacity: 22 });

    const task = await legacy.as<{ title: string }>(
      'service_role',
      `select title from public.tasks where id = $1`,
      [tid]
    );
    expect(task[0].title).toBe('Tugas Pengguna');

    const event = await legacy.as<{ payload: { n: number } }>(
      'service_role',
      `select payload from public.events where project_id = $1`,
      [pid]
    );
    expect(event[0].payload).toEqual({ n: 7 });
  });

  it('is idempotent: a second run does not fail and changes nothing', async () => {
    // Second application on an already-locked schema.
    await expect(legacy.db.exec(LOCKDOWN_SQL)).resolves.not.toThrow();

    const rows = await legacy.db.query<{ tablename: string; roles: string[] }>(
      `select tablename, roles::text[] as roles from pg_policies where schemaname='public' order by tablename`
    );
    expect(rows.rows).toHaveLength(9);
    for (const r of rows.rows) expect(r.roles).toEqual(['service_role']);
  });

  it('catches a stray public table: the sweep closes grants and enables RLS', async () => {
    /*
     * The explicit revoke lists nine table names. A tenth table in `public`
     * would otherwise sit outside both the revoke and the policy rewrite, so
     * 008 also sweeps whatever the list missed.
     *
     * Since T-6.02 the default privileges are closed too, so a new table no
     * longer starts readable by anon — the precondition here has to grant
     * anon explicitly to reproduce the stray-table state at all. That is itself
     * evidence R7 works.
     */
    await legacy.db.exec(`create table public.t601_stray (id int)`);
    await legacy.db.exec(`grant select, insert on table public.t601_stray to anon`);

    const before = await legacy.db.query<{ grantee: string }>(
      `select grantee from information_schema.role_table_grants
        where table_schema='public' and table_name='t601_stray' and grantee in ('anon','authenticated')`
    );
    expect(before.rows.length).toBeGreaterThan(0);

    await legacy.db.exec(LOCKDOWN_SQL);

    const after = await legacy.db.query<{ grantee: string }>(
      `select grantee from information_schema.role_table_grants
        where table_schema='public' and table_name='t601_stray' and grantee in ('anon','authenticated','PUBLIC')`
    );
    expect(after.rows).toEqual([]);

    const stored = await legacy.tryAs('anon', `select * from public.t601_stray`);
    expect(stored.ok).toBe(false);

    // and the server still reaches it
    const server = await legacy.tryAs('service_role', `select * from public.t601_stray`);
    expect(server.ok).toBe(true);

    await legacy.db.exec(`drop table public.t601_stray`);
  });

  it('the DOWN block is syntactically valid and reverses the lockdown', async () => {
    const down = extractDownBlock(LOCKDOWN_SQL);
    expect(down).toMatch(/create policy/i);

    await legacy.db.exec(down);

    const rows = await legacy.db.query<{ roles: string[] }>(
      `select roles::text[] as roles from pg_policies where schemaname='public'`
    );
    expect(rows.rows).toHaveLength(9);
    for (const r of rows.rows) expect(r.roles).toEqual(['public']);

    // and the gap is genuinely back, which is what DOWN means
    const anonWrite = await legacy.tryAs(
      'anon',
      `insert into public.projects (code, title) values ($1, 'anon')`,
      ['dd'.repeat(12)]
    );
    expect(anonWrite.ok).toBe(true);
  });
});
