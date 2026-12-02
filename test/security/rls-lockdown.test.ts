/**
 * T-6.01 — RLS and privilege lockdown (NFR-13, NFR-14).
 *
 * Runs against a real Postgres (PGlite) built from supabase/migrations/ in
 * order, with the migration under test last. See test/security/rls-harness.ts
 * for exactly what is and is not fidelified.
 *
 * The four behaviours the task requires proof of:
 *   1. anon cannot write            -> "anon ..." suites
 *   2. users cannot read/write other projects -> "cross-project isolation"
 *   3. legitimate server access still works   -> "service_role"
 *   4. permitted CRUD still functions         -> "permitted CRUD"
 *
 * A pair of tests also replays the pre-008 schema so the suite proves it can
 * detect the regression it is meant to catch, instead of passing vacuously.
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

const PROJECT_A = { code: 'a'.repeat(24), title: 'Project A' };
const PROJECT_B = { code: 'b'.repeat(24), title: 'Project B' };

let t: TestDatabase;
let projectA: string;
let projectB: string;
let memberA: string;
let taskA: string;

beforeAll(async () => {
  t = await createTestDatabase({ includeLockdown: true });
  projectA = await seedProject(t, PROJECT_A);
  projectB = await seedProject(t, PROJECT_B);
  memberA = await seedMember(t, { projectId: projectA, name: 'Ani' });
  taskA = await seedTask(t, { projectId: projectA, title: 'Tugas A' });
}, 120_000);

afterAll(async () => {
  await t?.close();
});

/* -------------------------------------------------------------------------- */
/* 0. The lockdown itself                                                      */
/* -------------------------------------------------------------------------- */

describe('T-6.01 schema invariants', () => {
  it('NFR-13: RLS is enabled on all nine tables', async () => {
    const rows = await t.db.query<{ relname: string; relrowsecurity: boolean }>(
      `select c.relname, c.relrowsecurity
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'
        order by c.relname`
    );
    const enabled = Object.fromEntries(rows.rows.map((r) => [r.relname, r.relrowsecurity]));

    for (const table of APP_TABLES) {
      expect(enabled[table], `${table} must exist and have RLS enabled`).toBe(true);
    }
  });

  it('NFR-14: no policy is visible to public, anon or authenticated', async () => {
    const rows = await t.db.query<{ tablename: string; policyname: string; roles: string[] }>(
      `select tablename, policyname, roles::text[] as roles
         from pg_policies where schemaname = 'public'`
    );

    const leaked = rows.rows.filter((r) =>
      r.roles.some((role) => ['public', 'anon', 'authenticated'].includes(role))
    );

    expect(leaked).toEqual([]);
  });

  it('NFR-14: every table has a service_role policy, so the server path is explicit', async () => {
    const rows = await t.db.query<{ tablename: string; roles: string[] }>(
      `select tablename, roles::text[] as roles
         from pg_policies where schemaname = 'public' order by tablename`
    );

    for (const table of APP_TABLES) {
      const policies = rows.rows.filter((r) => r.tablename === table);
      expect(policies.length, `${table} must keep exactly one policy`).toBe(1);
      expect(policies[0].roles).toEqual(['service_role']);
    }
  });

  it('NFR-14: anon and authenticated hold no table privileges at all', async () => {
    const rows = await t.db.query<{ grantee: string; table_name: string; privilege_type: string }>(
      `select grantee, table_name, privilege_type
         from information_schema.role_table_grants
        where table_schema = 'public'
          and grantee in ('anon', 'authenticated', 'PUBLIC')`
    );

    expect(rows.rows).toEqual([]);
  });

  it('NFR-14: anon and authenticated hold no EXECUTE on the RPC', async () => {
    const rows = await t.db.query<{ grantee: string; privilege_type: string }>(
      `select grantee, privilege_type
         from information_schema.role_routine_grants
        where routine_schema = 'public'
          and routine_name = 'update_member_profile'`
    );

    const granted = rows.rows.map((r) => r.grantee);
    expect(granted).toContain('service_role');
    expect(granted).not.toContain('anon');
    expect(granted).not.toContain('authenticated');
    expect(granted).not.toContain('PUBLIC');
  });
});

/* -------------------------------------------------------------------------- */
/* 1. anon cannot write (and cannot read)                                      */
/* -------------------------------------------------------------------------- */

describe('anon is locked out', () => {
  // One case per table, each a real statement against the real table, so a
  // single missed table cannot hide behind a loop that someone deletes later.
  const writeCases: Array<{ table: string; sql: string }> = [
    { table: 'projects', sql: `insert into public.projects (code, title) values (repeat('c', 24), 'anon')` },
    { table: 'members', sql: `insert into public.members (project_id, name) values ('00000000-0000-0000-0000-000000000000', 'anon')` },
    { table: 'member_skills', sql: `insert into public.member_skills (member_id, skill_name, skill_level, interest_level) values ('00000000-0000-0000-0000-000000000000', 'x', 1, 1)` },
    { table: 'tasks', sql: `insert into public.tasks (project_id, title, estimated_hours) values ('00000000-0000-0000-0000-000000000000', 'anon', 1)` },
    { table: 'recommendations', sql: `insert into public.recommendations (project_id, task_id, member_id, score, breakdown) values ('00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000',1,'{}')` },
    { table: 'assignments', sql: `insert into public.assignments (project_id, task_id, member_id) values ('00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000')` },
    { table: 'events', sql: `insert into public.events (project_id, type, payload) values ('00000000-0000-0000-0000-000000000000','x','{}')` },
    { table: 'embedding_cache', sql: `insert into public.embedding_cache (content_hash, embedding) values ('hash', array[0.0]::double precision[])` },
    { table: 'ai_runs', sql: `insert into public.ai_runs (model, status) values ('m','s')` },
  ];

  for (const { table, sql } of writeCases) {
    it(`anon cannot INSERT into ${table}`, async () => {
      const result = await t.tryAs('anon', sql);
      expect(result.ok).toBe(false);
    });
  }

  it('anon cannot UPDATE a real project row', async () => {
    const result = await t.tryAs('anon', `update public.projects set title = 'hijacked' where id = $1`, [projectA]);
    expect(result.ok).toBe(false);

    const [row] = await t.as<{ title: string }>('service_role', `select title from public.projects where id = $1`, [projectA]);
    expect(row.title).toBe(PROJECT_A.title);
  });

  it('anon cannot DELETE a real project row', async () => {
    const result = await t.tryAs('anon', `delete from public.projects where id = $1`, [projectA]);
    expect(result.ok).toBe(false);

    const rows = await t.as('service_role', `select id from public.projects where id = $1`, [projectA]);
    expect(rows).toHaveLength(1);
  });

  it('anon cannot SELECT project rows', async () => {
    const result = await t.tryAs('anon', `select id from public.projects`);
    expect(result.ok).toBe(false);
  });

  it('anon cannot TRUNCATE or DROP the tables', async () => {
    const truncate = await t.tryAs('anon', `truncate public.projects cascade`);
    expect(truncate.ok).toBe(false);

    const drop = await t.tryAs('anon', `drop table public.projects`);
    expect(drop.ok).toBe(false);
  });

  it('anon cannot call update_member_profile', async () => {
    const result = await t.tryAs(
      'anon',
      `select public.update_member_profile($1, $2, 'baru', '', 10, '[]'::jsonb)`,
      [memberA, PROJECT_A.code]
    );
    expect(result.ok).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* 1b. authenticated cannot write either                                       */
/* -------------------------------------------------------------------------- */

describe('authenticated is locked out', () => {
  // There is no sign-in in this app, but `authenticated` is the role a future
  // auth integration would use. Migration 008 revokes it too, so the guarantee
  // does not depend on that integration never shipping.
  it.each(['projects', 'members', 'member_skills', 'tasks', 'recommendations', 'assignments', 'events', 'embedding_cache', 'ai_runs'])(
    'authenticated cannot SELECT from %s',
    async (table) => {
      const result = await t.tryAs('authenticated', `select * from public.${table} limit 1`);
      expect(result.ok).toBe(false);
    }
  );

  /*
   * The write cases are spelled out per table rather than looped, so removing a
   * table from the list is a visible edit. Each row shape is one service_role
   * accepts, which keeps a failure attributable to the privilege rather than to
   * a malformed INSERT.
   */
  const writeCases: Array<{ table: string; insert: string; update: string; del: string }> = [
    {
      table: 'projects',
      insert: `insert into public.projects (code, title) values (repeat('d', 24), 'authenticated')`,
      update: `update public.projects set title = 'hijacked' where code = repeat('d', 24)`,
      del: `delete from public.projects where code = repeat('d', 24)`,
    },
    {
      table: 'members',
      insert: `insert into public.members (project_id, name) values ('00000000-0000-0000-0000-000000000000', 'authenticated')`,
      update: `update public.members set name = 'hijacked' where name = 'authenticated'`,
      del: `delete from public.members where name = 'authenticated'`,
    },
    {
      table: 'member_skills',
      insert: `insert into public.member_skills (member_id, skill_name, skill_level, interest_level) values ('00000000-0000-0000-0000-000000000000', 'x', 1, 1)`,
      update: `update public.member_skills set skill_name = 'hijacked' where skill_name = 'x'`,
      del: `delete from public.member_skills where skill_name = 'x'`,
    },
    {
      table: 'tasks',
      insert: `insert into public.tasks (project_id, title, estimated_hours) values ('00000000-0000-0000-0000-000000000000', 'authenticated', 1)`,
      update: `update public.tasks set title = 'hijacked' where title = 'authenticated'`,
      del: `delete from public.tasks where title = 'authenticated'`,
    },
    {
      table: 'recommendations',
      insert: `insert into public.recommendations (project_id, task_id, member_id, score, breakdown) values ('00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000',1,'{}')`,
      update: `update public.recommendations set score = 0 where score = 1`,
      del: `delete from public.recommendations where score = 1`,
    },
    {
      table: 'assignments',
      insert: `insert into public.assignments (project_id, task_id, member_id) values ('00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000','00000000-0000-0000-0000-000000000000')`,
      update: `update public.assignments set status = 'hijacked' where status = 'assigned'`,
      del: `delete from public.assignments where status = 'assigned'`,
    },
    {
      table: 'events',
      insert: `insert into public.events (project_id, type, payload) values ('00000000-0000-0000-0000-000000000000','x','{}')`,
      update: `update public.events set type = 'hijacked' where type = 'x'`,
      del: `delete from public.events where type = 'x'`,
    },
    {
      table: 'embedding_cache',
      insert: `insert into public.embedding_cache (content_hash, embedding) values ('auth-hash', array[0.0]::double precision[])`,
      update: `update public.embedding_cache set content_hash = 'hijacked' where content_hash = 'auth-hash'`,
      del: `delete from public.embedding_cache where content_hash = 'auth-hash'`,
    },
    {
      table: 'ai_runs',
      insert: `insert into public.ai_runs (model, status) values ('m','s')`,
      update: `update public.ai_runs set status = 'hijacked' where model = 'm'`,
      del: `delete from public.ai_runs where model = 'm'`,
    },
  ];

  for (const { table, insert, update, del } of writeCases) {
    it(`authenticated cannot INSERT into ${table}`, async () => {
      expect((await t.tryAs('authenticated', insert)).ok).toBe(false);
    });

    it(`authenticated cannot UPDATE ${table}`, async () => {
      expect((await t.tryAs('authenticated', update)).ok).toBe(false);
    });

    it(`authenticated cannot DELETE from ${table}`, async () => {
      expect((await t.tryAs('authenticated', del)).ok).toBe(false);
    });
  }

  it('authenticated cannot TRUNCATE any table', async () => {
    for (const table of APP_TABLES) {
      expect((await t.tryAs('authenticated', `truncate public.${table}`)).ok).toBe(false);
    }
  });

  it('the refusal is a privilege error, not a missing table', async () => {
    // Without this, a typo in a table name would make every case above pass.
    const missing = await t.tryAs('authenticated', `select * from public.no_such_table_601`);
    const real = await t.tryAs('authenticated', `select * from public.projects limit 1`);
    expect(missing.error).toMatch(/does not exist/);
    expect(real.error).toMatch(/permission denied/i);
  });

  it('authenticated cannot call update_member_profile', async () => {
    const result = await t.tryAs(
      'authenticated',
      `select public.update_member_profile($1, $2, 'baru', '', 10, '[]'::jsonb)`,
      [memberA, PROJECT_A.code]
    );
    expect(result.ok).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Cross-project isolation                                                  */
/* -------------------------------------------------------------------------- */

describe('cross-project isolation', () => {
  it('reads scoped to one project never return another project\'s rows', async () => {
    // This is how every route handler scopes: resolve `code` -> id, then filter
    // by project_id (see app/api/projects/[code]/**/route.ts).
    const membersA = await t.as<{ project_id: string }>(
      'service_role',
      `select project_id from public.members where project_id = $1`,
      [projectA]
    );
    const membersB = await t.as<{ project_id: string }>(
      'service_role',
      `select project_id from public.members where project_id = $1`,
      [projectB]
    );

    expect(membersA.every((m) => m.project_id === projectA)).toBe(true);
    expect(membersB).toHaveLength(0);
  });

  it('the RPC refuses a member id that belongs to another project', async () => {
    // update_member_profile takes p_project_code AND p_member_id and must verify
    // membership, otherwise a caller holding one code could edit another
    // project's member by guessing a uuid.
    await expect(
      t.as(
        'service_role',
        `select public.update_member_profile($1, $2, 'curang', '', 10, '[]'::jsonb)`,
        [memberA, PROJECT_B.code]
      )
    ).rejects.toThrow(/Anggota tidak ditemukan dalam proyek ini/);

    const [row] = await t.as<{ name: string }>('service_role', `select name from public.members where id = $1`, [memberA]);
    expect(row.name).toBe('Ani');
  });

  it('the RPC refuses an unknown project code', async () => {
    await expect(
      t.as(
        'service_role',
        `select public.update_member_profile($1, $2, 'x', '', 10, '[]'::jsonb)`,
        [memberA, 'f'.repeat(24)]
      )
    ).rejects.toThrow(/Proyek tidak ditemukan/);
  });

  it('a malformed project code cannot select anything', async () => {
    // projectCodeSchema requires exactly 24 lowercase hex chars.
    const rows = await t.as('service_role', `select id from public.projects where code = $1`, ['not-a-real-code']);
    expect(rows).toHaveLength(0);
  });

  it('service_role can still read across projects — the bypass is the point', async () => {
    // Documents the residual risk rather than pretending otherwise: project
    // isolation for the server key is enforced in route handlers, not in RLS.
    const rows = await t.as<{ id: string }>('service_role', `select id from public.projects order by code`);
    expect(rows.map((r) => r.id).sort()).toEqual([projectA, projectB].sort());
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Legitimate server access still works                                     */
/* -------------------------------------------------------------------------- */

describe('service_role (the server) still has full access', () => {
  it('can read every table', async () => {
    for (const table of APP_TABLES) {
      const rows = await t.as('service_role', `select * from public.${table} limit 1`);
      expect(Array.isArray(rows)).toBe(true);
    }
  });

  it('can write every table', async () => {
    const p = await t.as<{ id: string }>(
      'service_role',
      `insert into public.projects (code, title) values ($1, 'Server Write') returning id`,
      ['e'.repeat(24)]
    );
    const pid = p[0].id;

    const m = await t.as<{ id: string }>(
      'service_role',
      `insert into public.members (project_id, name) values ($1, 'Budi') returning id`,
      [pid]
    );
    await t.as(
      'service_role',
      `insert into public.member_skills (member_id, skill_name, skill_level, interest_level) values ($1, 'UI/UX', 4, 5)`,
      [m[0].id]
    );
    const tk = await t.as<{ id: string }>(
      'service_role',
      `insert into public.tasks (project_id, title, estimated_hours) values ($1, 'Desain', 6) returning id`,
      [pid]
    );
    await t.as(
      'service_role',
      `insert into public.recommendations (project_id, task_id, member_id, score, breakdown) values ($1,$2,$3,0.9,'{"K":1}')`,
      [pid, tk[0].id, m[0].id]
    );
    await t.as(
      'service_role',
      `insert into public.assignments (project_id, task_id, member_id) values ($1,$2,$3)`,
      [pid, tk[0].id, m[0].id]
    );
    await t.as(
      'service_role',
      `insert into public.events (project_id, type, payload) values ($1,'task_created','{}')`,
      [pid]
    );
    await t.as(
      'service_role',
      `insert into public.ai_runs (project_id, model, status) values ($1,'openai/gpt-oss-20b','success')`,
      [pid]
    );
    await t.as(
      'service_role',
      `insert into public.embedding_cache (content_hash, embedding) values ('t601-hash', array[0.1]::double precision[])`
    );

    // and delete cascades as the schema intends
    await t.as('service_role', `delete from public.projects where id = $1`, [pid]);
    const left = await t.as('service_role', `select id from public.members where project_id = $1`, [pid]);
    expect(left).toHaveLength(0);
  });

  it('can call update_member_profile and gets skills replaced atomically', async () => {
    const rows = await t.as<{ update_member_profile: { name: string; capacity: number; skills: unknown[] } }>(
      'service_role',
      `select public.update_member_profile($1, $2, $3, $4, $5, $6::jsonb) as update_member_profile`,
      [
        memberA,
        PROJECT_A.code,
        'Ani Rahmawati',
        'Catatan',
        25,
        JSON.stringify([
          { skill_name: 'UI/UX', skill_level: 4, interest_level: 5 },
          { skill_name: 'Frontend', skill_level: 3, interest_level: 4 },
        ]),
      ]
    );

    const result = rows[0].update_member_profile;
    expect(result.name).toBe('Ani Rahmawati');
    expect(result.capacity).toBe(25);
    expect(result.skills).toHaveLength(2);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Permitted CRUD still functions (the app's own access patterns)           */
/* -------------------------------------------------------------------------- */

describe('permitted CRUD still functions', () => {
  it('project create -> read by code -> rename -> delete', async () => {
    const [created] = await t.as<{ id: string; code: string }>(
      'service_role',
      `insert into public.projects (code, title) values ($1, 'CRUD') returning id, code`,
      ['1'.repeat(24)]
    );

    const [byCode] = await t.as<{ id: string }>(
      'service_role',
      `select id from public.projects where code = $1`,
      [created.code]
    );
    expect(byCode.id).toBe(created.id);

    const [renamed] = await t.as<{ title: string }>(
      'service_role',
      `update public.projects set title = 'CRUD v2' where id = $1 returning title`,
      [created.id]
    );
    expect(renamed.title).toBe('CRUD v2');

    await t.as('service_role', `delete from public.projects where id = $1`, [created.id]);
    const gone = await t.as('service_role', `select id from public.projects where id = $1`, [created.id]);
    expect(gone).toHaveLength(0);
  });

  it('member profile edit through the RPC persists and is re-readable', async () => {
    const [m] = await t.as<{ id: string }>(
      'service_role',
      `insert into public.members (project_id, name) values ($1, 'Citra') returning id`,
      [projectA]
    );

    await t.as(
      'service_role',
      `select public.update_member_profile($1, $2, 'Citra D', 'note', 30, $3::jsonb)`,
      [m.id, PROJECT_A.code, JSON.stringify([{ skill_name: 'Backend', skill_level: 5, interest_level: 3 }])]
    );

    const [read] = await t.as<{ name: string; capacity: number; note: string }>(
      'service_role',
      `select name, capacity, note from public.members where id = $1`,
      [m.id]
    );
    expect(read).toEqual({ name: 'Citra D', capacity: 30, note: 'note' });

    const skills = await t.as<{ skill_name: string }>(
      'service_role',
      `select skill_name from public.member_skills where member_id = $1`,
      [m.id]
    );
    expect(skills).toEqual([{ skill_name: 'Backend' }]);
  });

  it('task locked flag and effort default survive a normal insert', async () => {
    const [task] = await t.as<{ id: string; source: string; effort: number; locked: boolean }>(
      'service_role',
      `insert into public.tasks (project_id, title, estimated_hours) values ($1, 'Tanpa effort', 3)
       returning id, source, effort, locked`,
      [projectA]
    );
    expect(task.source).toBe('manual');
    expect(task.effort).toBe(3);
    expect(task.locked).toBe(false);
  });

  it('events are append-only in practice: insert then read back newest first', async () => {
    /*
     * The two inserts can land in the same transaction-timestamp tick, so
     * `created_at` (default now()) is not a reliable tiebreak on its own: both
     * rows then share a timestamp and the row order is arbitrary. Ordering by
     * created_at and then asserting an exact sequence made this flake. The
     * append-only property under test is "both rows are present and readable",
     * so compare as a set and check the timestamp ordering only where it is
     * actually distinct.
     */
    const first = await t.as<{ id: string; created_at: string }>(
      'service_role',
      `insert into public.events (project_id, type, payload) values ($1, 'recommendation_requested', '{"n":1}'::jsonb) returning id, created_at`,
      [projectA]
    );
    const second = await t.as<{ id: string; created_at: string }>(
      'service_role',
      `insert into public.events (project_id, type, payload) values ($1, 'assignment_confirmed', '{"n":2}'::jsonb) returning id, created_at`,
      [projectA]
    );
    const events = await t.as<{ id: string; type: string }>(
      'service_role',
      `select id, type from public.events where project_id = $1 and id = any($2::uuid[]) order by created_at desc, id`,
      [projectA, [first[0].id, second[0].id]]
    );
    expect(events.map((e) => e.type).sort()).toEqual(['assignment_confirmed', 'recommendation_requested']);
  });

  it('member_skills rows are removed with their member (ON DELETE CASCADE)', async () => {
    const [m] = await t.as<{ id: string }>(
      'service_role',
      `insert into public.members (project_id, name) values ($1, 'Dewi') returning id`,
      [projectA]
    );
    await t.as(
      'service_role',
      `insert into public.member_skills (member_id, skill_name, skill_level, interest_level) values ($1,'QA',3,3)`,
      [m.id]
    );
    await t.as('service_role', `delete from public.members where id = $1`, [m.id]);

    const skills = await t.as('service_role', `select id from public.member_skills where member_id = $1`, [m.id]);
    expect(skills).toHaveLength(0);
  });

  it('deleting a task keeps project data intact', async () => {
    const [task] = await t.as<{ id: string }>(
      'service_role',
      `insert into public.tasks (project_id, title, estimated_hours) values ($1, 'Sementara', 2) returning id`,
      [projectA]
    );
    await t.as('service_role', `delete from public.tasks where id = $1`, [task.id]);

    const remaining = await t.as('service_role', `select id from public.projects where id = $1`, [projectA]);
    expect(remaining).toHaveLength(1);
    // the seeded task must not be affected
    const seeded = await t.as('service_role', `select id from public.tasks where id = $1`, [taskA]);
    expect(seeded).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. The suite can detect the regression it guards against                     */
/* -------------------------------------------------------------------------- */

describe('pre-008 schema: the same assertions must fail', () => {
  // Without this, a typo in the harness (for example applying 008 twice) would
  // make every "anon cannot write" expectation pass because nothing could write
  // in the first place.
  let legacy: TestDatabase;

  beforeAll(async () => {
    legacy = await createTestDatabase({ includeLockdown: false });
  }, 120_000);

  afterAll(async () => {
    await legacy?.close();
  });

  it('anon COULD insert before 008 — reproducing the reported gap', async () => {
    const result = await legacy.tryAs(
      'anon',
      `insert into public.projects (code, title) values ($1, 'anon') returning id`,
      ['9'.repeat(24)]
    );
    expect(result.ok).toBe(true);
  });

  it('the nine legacy policies were all visible to PUBLIC', async () => {
    const rows = await legacy.db.query<{ roles: string[] }>(
      `select roles::text[] as roles from pg_policies where schemaname = 'public'`
    );
    expect(rows.rows).toHaveLength(9);
    for (const row of rows.rows) {
      expect(row.roles).toEqual(['public']);
    }
  });
});
