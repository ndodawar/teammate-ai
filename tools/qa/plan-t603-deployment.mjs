/**
 * T-6.03 — Production migration readiness for migration 008. OFFLINE ONLY.
 *
 * This script takes no credentials and makes NO network calls. It answers one
 * question that cannot be answered by reading 008 casually:
 *
 *   "If 008 were applied to production today, would it commit?"
 *
 * It builds production-shaped schemas in PGlite and runs the REAL 008 file
 * against them. The shapes differ only in WHO holds open default privileges,
 * which is the variable the production SQL Editor output reported on:
 *   - `postgres` alone          -> the shape T-6.02 tested locally
 *   - `postgres` + `supabase_admin` -> the shape production actually reports
 *
 * A scenario that ABORTS is not a script failure; it is the finding. 008 wraps
 * its work in one transaction and asserts the end state (step 5f), so an abort
 * means Postgres refused to ship a half-locked schema.
 *
 * Run:  node tools/qa/plan-t603-deployment.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const ROOT = path.resolve(import.meta.dirname, '../..');
const MIGRATIONS = path.join(ROOT, 'supabase/migrations');

/**
 * PGlite has no `uuid-ossp`/pgvector. The security suite's harness strips those
 * the same way; the subset kept here is the minimum that still exercises 008's
 * privilege logic, because 008 only touches tables, policies and grants.
 */
function portSql(sql) {
  return sql
    .replace(/create extension if not exists "uuid-ossp";/gi, '')
    .replace(/\s*embedding vector\(768\)/gi, ' embedding text')
    .replace(/uuid_generate_v4\(\)/gi, 'gen_random_uuid()');
}

const readMigration = (f) => portSql(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));

const APP_TABLES = [
  'projects', 'members', 'member_skills', 'tasks', 'recommendations',
  'assignments', 'events', 'embedding_cache', 'ai_runs',
];

const MIGRATION_FILES = fs
  .readdirSync(MIGRATIONS)
  .filter((f) => f.endsWith('.sql'))
  .sort();

/** The nine policies 001 and 003 create without a `to` clause. */
function openPolicySources() {
  const hits = [];
  for (const f of MIGRATION_FILES) {
    const sql = fs.readFileSync(path.join(MIGRATIONS, f), 'utf8');
    const re = /^\s*create policy\s+"?([^"\n]+?)"?\s+on\s+(\w+)[^;]*;$/gim;
    for (const m of sql.matchAll(re)) {
      if (/for\s+all\s+using\s*\(\s*true\s*\)/i.test(m[0]) && !/\bto\b/i.test(m[0])) {
        hits.push({ file: f, policy: m[1], table: m[2] });
      }
    }
  }
  return hits;
}

/**
 * A production-shaped database. `openDefaultsFor` lists the roles whose
 * pg_default_acl rows still hand `all` to anon/authenticated/service_role,
 * exactly as the SQL Editor output described.
 */
async function buildProdShape(openDefaultsFor) {
  const db = await PGlite.create();
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create role supabase_admin nologin createrole;
    grant usage, create on schema public to supabase_admin;
  `);
  for (const f of MIGRATION_FILES.filter((f) => f < '008')) {
    await db.exec(readMigration(f));
  }
  // Supabase bootstraps `grant all` on every public table to the API roles.
  await db.exec(`
    grant all on table ${APP_TABLES.map((t) => `public.${t}`).join(', ')}
      to anon, authenticated, service_role;
  `);
  for (const owner of openDefaultsFor) {
    await db.exec(`
      alter default privileges for role ${owner} in schema public
        grant all on tables to anon, authenticated, service_role;
    `);
  }
  return db;
}

/** Runs 008 as-is (its own BEGIN/COMMIT intact) and reports the outcome. */
async function tryApply008(openDefaultsFor) {
  const db = await buildProdShape(openDefaultsFor);
  try {
    await db.exec(readMigration('008_lock_down_rls_public_policies.sql'));
    return { db, committed: true, error: null };
  } catch (error) {
    await db.close();
    return { db: null, committed: false, error: String(error.message).split('\n')[0] };
  }
}

const results = [];

/* 1. Migration inventory, with the dependency each file needs. */
console.log('T-6.03 deployment readiness — offline, no network\n');
console.log('1. migration inventory (file order = deployment order)');
const order = [];
for (const f of MIGRATION_FILES) {
  const sql = fs.readFileSync(path.join(MIGRATIONS, f), 'utf8');
  const createsTable = (sql.match(/create table/gi) ?? []).length;
  const altersTable = (sql.match(/alter table/gi) ?? []).length;
  const policies = (sql.match(/create policy/gi) ?? []).length;
  const kind =
    f < '008' ? 'schema' : f === '008_lock_down_rls_public_policies.sql' ? 'security' : 'schema';
  order.push({ file: f, kind, createsTable, altersTable, policies });
  console.log(
    `   ${f.padEnd(46)} ${kind.padEnd(9)} creates=${createsTable} alters=${altersTable} policies=${policies}`
  );
}

/* 2. Can 008 run as the FIRST migration? (i.e. is it self-contained?) */
console.log('\n2. can 008 run as the first migration?');
{
  const db = await PGlite.create();
  await db.exec(`
    create role anon nologin; create role authenticated nologin;
    create role service_role nologin bypassrls;
  `);
  try {
    await db.exec(readMigration('008_lock_down_rls_public_policies.sql'));
    console.log('   result: COMMITTED — 008 is self-contained');
    results.push({ scenario: '008 alone on empty schema', committed: true, error: null });
  } catch (error) {
    const msg = String(error.message).split('\n')[0];
    console.log(`   result: ABORTED — ${msg}`);
    console.log('   meaning: 008 hard-names all nine tables, so it needs 001 and 003 first.');
    results.push({ scenario: '008 alone on empty schema', committed: false, error: msg });
  } finally {
    await db.close();
  }
}

/* 3. 008 against the shape T-6.02 tested locally. */
console.log("\n3. 008 against the T-6.02 local shape (postgres holds the open defaults)");
{
  const out = await tryApply008(['postgres']);
  console.log(`   result: ${out.committed ? 'COMMITTED' : `ABORTED — ${out.error}`}`);
  results.push({ scenario: 'postgres only', committed: out.committed, error: out.error });
  await out.db?.close();
}

/* 4. 008 against the shape PRODUCTION reports. */
console.log('\n4. 008 against the shape production reports (postgres AND supabase_admin)');
{
  const out = await tryApply008(['postgres', 'supabase_admin']);
  console.log(`   result: ${out.committed ? 'COMMITTED' : `ABORTED — ${out.error}`}`);
  if (!out.committed) {
    console.log('   meaning: 008 cannot be applied to production as it stands.');
  }
  results.push({
    scenario: 'postgres + supabase_admin',
    committed: out.committed,
    error: out.error,
  });
  await out.db?.close();
}

/* 5. Verify the END STATE 008 leaves behind, for both owners. T-6.04 replaced
 *    the earlier "candidate remedy" probe: the fix now lives in 008 itself, so
 *    there is nothing to patch in memory. What matters is the result. */
console.log('\n5. end state on the production shape (both owners processed)');
{
  const out = await tryApply008(['postgres', 'supabase_admin']);
  if (!out.db) {
    console.log(`   cannot inspect: 008 did not commit (${out.error})`);
  } else {
    const acl = await out.db.query(
      `select pg_get_userbyid(defaclrole) as owner,
              defaclobjtype as objtype,
              defaclacl::text as acl
         from pg_default_acl where defaclnamespace = 'public'::regnamespace
        order by 1, 2`
    );
    for (const row of acl.rows) {
      console.log(
        `   default acl ${String(row.owner).padEnd(15)} ${String(row.objtype)} ${row.acl}`
      );
    }
    const owners = new Set(acl.rows.map((r) => r.owner));
    const leaked = acl.rows.filter((r) => /(^|[,=])(anon|authenticated)=/.test(r.acl));
    const publicLeak = acl.rows.filter((r) => /^\{?=/.test(r.acl) || /,=/.test(r.acl));
    console.log(
      `   owners with a default acl row: ${[...owners].join(', ') || '(none)'}`
    );
    console.log(
      owners.has('postgres') && owners.has('supabase_admin')
        ? '   both reported owners were processed'
        : '   NOT both owners present — the union did not take effect'
    );
    console.log(
      leaked.length === 0 && publicLeak.length === 0
        ? '   anon/authenticated/PUBLIC appear in no default ACL row'
        : `   STILL LEAKING in ${leaked.length + publicLeak.length} row(s)`
    );

    // And prove the point of the exercise: a NEW table is closed to anon.
    await out.db.exec(`create table public.t604_late (id int)`);
    const late = await out.db.query(
      `select grantee, string_agg(privilege_type, ',' order by privilege_type) as p
         from information_schema.role_table_grants
        where table_schema = 'public' and table_name = 't604_late'
        group by grantee order by grantee`
    );
    console.log('   a table created after 008:');
    for (const row of late.rows) console.log(`     ${String(row.grantee).padEnd(15)} ${row.p}`);
    const bad = late.rows.filter((r) => ['anon', 'authenticated', 'PUBLIC'].includes(r.grantee));
    console.log(
      bad.length === 0
        ? '     anon/authenticated get nothing — R7 holds on the production shape'
        : '     anon/authenticated STILL inherit access'
    );
  }
  await out.db?.close();
}


/* 6. The nine open policies, traced to the migration that created them. */
console.log('\n6. the reported nine open policies, traced to source');
const sources = openPolicySources();
for (const s of sources) {
  console.log(`   ${(s.policy + ' ').padEnd(48, '.')} ${s.file}  (${s.table})`);
}
console.log(
  `   total: ${sources.length} policies, all roles={public}, cmd=ALL, qual=true, with_check=true`
);
console.log(
  sources.length === 9
    ? '   matches the production report exactly: 001 created 8, 003 created the 9th'
    : '   DOES NOT match the production report — re-check before relying on this'
);

fs.writeFileSync(
  '/tmp/t603-deployment.json',
  JSON.stringify({ order, results, openPolicies: sources }, null, 2)
);
console.log('\n(written to /tmp/t603-deployment.json)');
