/**
 * T-6.09 — migration 009 (`projects.technologies`) safety properties.
 *
 * The column is the one schema change this task introduces, and production runs
 * migrations out of band, so three things must hold:
 *   1. It is additive and idempotent — re-running it must not fail.
 *   2. Existing projects keep NULL, i.e. "not specified". No technology list is
 *      fabricated for projects created before the column existed.
 *   3. The route keeps working on a deployment where the migration has NOT run:
 *      the `42703` degradation path is exercised against a real Postgres engine,
 *      not against a stubbed error code.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  createTestDatabase,
  portSqlForPglite,
  seedProject,
  type TestDatabase,
} from './rls-harness';

const MIGRATION_SQL = portSqlForPglite(
  fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/009_project_technologies.sql'),
    'utf8'
  )
);

/** Runs one statement as service_role (bypasses RLS, as the API route does). */
const sql = <T = Record<string, unknown>>(
  t: TestDatabase,
  statement: string,
  params?: unknown[]
) => t.as<T>('service_role', statement, params);

describe('migration 009 — projects.technologies', () => {
  let db: TestDatabase;
  let codeSeq = 0;
  const nextCode = () => `t609${String(++codeSeq).padStart(20, '0')}`;

  beforeAll(async () => {
    // The shared harness applies every migration in order, including 009.
    db = await createTestDatabase({ includeLockdown: false });
  }, 120_000);

  afterAll(async () => {
    await db?.close();
  });

  it('adds a nullable text[] column', async () => {
    const rows = await sql<{ data_type: string; is_nullable: string }>(
      db,
      `select data_type, is_nullable
         from information_schema.columns
        where table_name = 'projects' and column_name = 'technologies'`
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].data_type).toBe('ARRAY');
    expect(rows[0].is_nullable).toBe('YES');
  });

  it('is idempotent: applying it twice does not fail', async () => {
    await expect(db.db.exec(MIGRATION_SQL)).resolves.toBeDefined();
  });

  it('leaves existing projects NULL rather than inventing a technology list', async () => {
    const projectId = await seedProject(db, { code: nextCode(), title: 'Proyek Lama' });
    const rows = await sql<{ technologies: string[] | null }>(
      db,
      `select technologies from projects where id = $1`,
      [projectId]
    );
    expect(rows[0].technologies).toBeNull();
  });

  it('stores and reads back a technology list unchanged', async () => {
    const projectId = await seedProject(db, { code: nextCode(), title: 'Proyek Baru' });
    await sql(db, `update projects set technologies = $1 where id = $2`, [
      ['Next.js', 'PostgreSQL'],
      projectId,
    ]);
    const rows = await sql<{ technologies: string[] }>(
      db,
      `select technologies from projects where id = $1`,
      [projectId]
    );
    expect(rows[0].technologies).toEqual(['Next.js', 'PostgreSQL']);
  });

  it('reports 42703 for a select on the column when the migration has not run', async () => {
    /*
     * This is the exact failure the route's retry branch keys on. Asserting the
     * SQLSTATE against a real engine is what makes the branch honest: if Postgres
     * reported something else, the route would answer 500 instead of degrading,
     * and this test would say so.
     */
    await db.db.exec(`alter table projects drop column technologies;`);
    try {
      await expect(sql(db, `select technologies from projects limit 1`)).rejects.toMatchObject({
        code: '42703',
      });
      // The degraded query the route falls back to must still work.
      const rows = await sql<{ title: string }>(db, `select title from projects limit 1`);
      expect(Array.isArray(rows)).toBe(true);
      expect(rows[0]).toHaveProperty('title');
    } finally {
      await db.db.exec(MIGRATION_SQL);
    }
  });
});
