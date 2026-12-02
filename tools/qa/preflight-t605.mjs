/**
 * T-6.05 — preflight runner and read-only auditor for migration 008.
 *
 * Two jobs, both local:
 *
 *   --audit   Parse tools/qa/preflight-t605.sql and PROVE it is read-only:
 *             every statement must be a SELECT/WITH, and no write keyword may
 *             appear outside a comment or string literal. This is the mechanical
 *             check the task asks for; a human reading 400 lines will miss one.
 *
 *   --dry-run Execute the same SQL against PGlite schemas built to represent the
 *             open (pre-008) and closed (post-008) states, so the queries are
 *             known to run and known to tell those states apart BEFORE anyone
 *             pastes them into a production SQL Editor.
 *
 * No credentials. No network. Nothing here connects to Supabase.
 *
 * Run:
 *   node tools/qa/preflight-t605.mjs --audit
 *   node tools/qa/preflight-t605.mjs --dry-run
 */
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SQL_FILE = path.join(ROOT, 'tools/qa/preflight-t605.sql');
const MIGRATIONS = path.join(ROOT, 'supabase/migrations');

const sql = fs.readFileSync(SQL_FILE, 'utf8');

/**
 * Strip comments and string literals, so the keyword audit looks only at code.
 * Order matters: block comments, then line comments, then quoted strings.
 */
function stripCommentsAndStrings(text) {
  let out = text;
  out = out.replace(/\/\*[\s\S]*?\*\//g, ' '); // /* block */
  out = out.replace(/--[^\n]*/g, ' '); // -- line
  out = out.replace(/'(?:[^']|'')*'/g, "''"); // 'string' with '' escapes
  out = out.replace(/"(?:[^"]|"")*"/g, '""'); // "identifier"
  out = out.replace(/\$\$[\s\S]*?\$\$/g, ' '); // $$dollar quoted$$
  return out;
}

/** Split on semicolons that are outside strings/comments (already stripped). */
function statements(text) {
  return text
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

function audit() {
  const code = stripCommentsAndStrings(sql);
  const stmts = statements(code);

  const FORBIDDEN = [
    'alter', 'create', 'drop', 'grant', 'revoke', 'insert', 'update', 'delete',
    'truncate', 'comment', 'copy', 'vacuum', 'analyze', 'cluster', 'reindex',
    'refresh', 'call', 'do', 'execute', 'set', 'reset', 'lock', 'notify',
    'listen', 'unlisten', 'import', 'security', 'reassign', 'discard',
  ];

  const problems = [];

  for (const stmt of stmts) {
    const head = stmt.replace(/^\(*\s*/, '').split(/\s+/)[0].toLowerCase();
    if (!['select', 'with'].includes(head)) {
      problems.push(`statement does not start with SELECT/WITH: "${stmt.slice(0, 60)}…"`);
    }
    for (const word of FORBIDDEN) {
      // word boundary; `update` inside `pg_stat_user_tables` must not trip it
      const re = new RegExp(`(^|[^a-z0-9_])${word}([^a-z0-9_]|$)`, 'i');
      if (re.test(stmt)) {
        problems.push(`forbidden keyword "${word}" in: "${stmt.slice(0, 80).replace(/\s+/g, ' ')}…"`);
      }
    }
  }

  /* Named catalogue views only — the preflight must not read user data. */
  const raw = sql.toLowerCase();
  const knownCatalogues = [
    'pg_roles', 'pg_class', 'pg_namespace', 'pg_proc', 'pg_default_acl',
    'pg_policies', 'pg_tables', 'pg_stat_user_tables', 'pg_auth_members',
    'information_schema.role_table_grants', 'information_schema.column_privileges',
    'information_schema.role_usage_grants', 'pg_catalog', 'information_schema',
  ];
  const referencesAppTable = /\bfrom\s+(public\.)?(projects|members|tasks|events|recommendations|assignments|embedding_cache|ai_runs|member_skills)\b/i.test(
    stripCommentsAndStrings(sql).replace(/'[^']*'/g, "''")
  );
  if (referencesAppTable) {
    problems.push('the preflight reads an application table directly; it must use catalogues only');
  }

  console.log('T-6.05 read-only audit of tools/qa/preflight-t605.sql\n');
  console.log(`  statements found : ${stmts.length}`);
  console.log(`  SELECT/WITH only : ${problems.length === 0 ? 'yes' : 'NO'}`);
  console.log(`  catalogue views  : ${knownCatalogues.filter((v) => raw.includes(v)).length} recognised`);
  console.log(`  reads app tables : ${referencesAppTable ? 'YES (problem)' : 'no'}`);

  if (problems.length) {
    console.log('\n  PROBLEMS:');
    for (const p of problems) console.log(`   - ${p}`);
    process.exitCode = 1;
    return false;
  }
  console.log('\n  verdict: READ-ONLY. No ALTER/CREATE/DROP/GRANT/REVOKE/INSERT/UPDATE/DELETE.');
  return true;
}

/* ------------------------------------------------------------------------- */

function portSql(text) {
  return text
    .replace(/create extension if not exists "uuid-ossp";/gi, '')
    .replace(/\s*embedding vector\(768\)/gi, ' embedding text')
    .replace(/uuid_generate_v4\(\)/gi, 'gen_random_uuid()');
}

const readMigration = (f) => portSql(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));

const MIGRATION_FILES = fs
  .readdirSync(MIGRATIONS)
  .filter((f) => f.endsWith('.sql'))
  .sort();

/** Split the preflight into individual statements so each can be run/reported. */
function preflightStatements() {
  // Keep comments for readability in output, but split on top-level semicolons.
  const out = [];
  let current = '';
  let inString = false;
  let inBlockComment = false;
  let inLineComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      current += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      current += ch;
      if (ch === '*' && next === '/') {
        current += next;
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (inString) {
      current += ch;
      if (ch === "'") inString = false;
      continue;
    }
    if (ch === '-' && next === '-') {
      inLineComment = true;
      current += ch;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      current += ch;
      continue;
    }
    if (ch === "'") {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (current.trim()) out.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** A "check" label is a string literal aliased as check, e.g. 'Q1 identity' as check. */
function checkLabel(stmt) {
  const m = stmt.match(/'([^']+)'\s+as\s+check/i);
  return m ? m[1] : null;
}

async function buildOpen() {
  const db = await PGlite.create();
  await db.exec(`
    create role anon nologin noinherit;
    create role authenticated nologin noinherit;
    create role service_role nologin noinherit bypassrls;
    create role supabase_admin nologin noinherit createrole;
    grant usage, create on schema public to supabase_admin;
  `);
  for (const f of MIGRATION_FILES.filter((f) => f < '008')) await db.exec(readMigration(f));
  // Supabase bootstrap: open defaults + broad grants.
  await db.exec(`
    alter default privileges for role postgres in schema public
      grant all on tables to anon, authenticated, service_role;
    alter default privileges for role supabase_admin in schema public
      grant all on tables to anon, authenticated, service_role;
    grant all on table public.projects, public.members, public.member_skills,
      public.tasks, public.recommendations, public.assignments, public.events,
      public.embedding_cache, public.ai_runs to anon, authenticated, service_role;
    grant execute on function public.update_member_profile(
      uuid, text, text, text, int, jsonb) to anon, authenticated;
  `);
  return db;
}

/**
 * 006's protections were undone: the function was dropped and recreated after
 * the lockdown. PostgreSQL re-grants EXECUTE to PUBLIC on a fresh CREATE, and
 * the old explicit grants (service_role) are gone with the dropped object.
 * Q14 must say OPEN. (Measured: `create or replace` preserves proacl, but
 * `drop` + `create` does not — so this state is reachable in production.)
 */
async function buildHalfApplied() {
  const db = await buildOpen();
  await db.exec(`
    drop function public.update_member_profile(uuid, text, text, text, int, jsonb);
    create function public.update_member_profile(
      p_member_id uuid, p_project_code text, p_name text, p_note text,
      p_capacity int, p_skills jsonb
    ) returns jsonb language sql as 'select null::jsonb';
  `);
  return db;
}

/**
 * The executing role owns the tables but has no USAGE on supabase_admin, and is
 * not a superuser. Q3 and Q4 must report BLOCKED for that owner — this is the
 * exact production question T-6.04 could not answer.
 */
async function buildNoAuthority() {
  const db = await PGlite.create();
  await db.exec(`
    create role anon nologin noinherit;
    create role authenticated nologin noinherit;
    create role service_role nologin noinherit bypassrls;
    create role supabase_admin nologin noinherit createrole;
    create role migrator nologin;
    grant usage, create on schema public to supabase_admin, migrator;
  `);
  for (const f of MIGRATION_FILES.filter((f) => f < '008')) await db.exec(readMigration(f));
  for (const t of [
    'projects', 'members', 'member_skills', 'tasks', 'recommendations',
    'assignments', 'events', 'embedding_cache', 'ai_runs',
  ]) {
    await db.exec(`alter table public.${t} owner to migrator`);
  }
  await db.exec(`
    alter default privileges for role supabase_admin in schema public
      grant all on tables to anon, authenticated, service_role;
  `);
  return db;
}

async function buildClosed() {
  const db = await buildOpen();
  await db.exec(readMigration('008_lock_down_rls_public_policies.sql'));
  return db;
}

async function runPreflight(db, label) {
  const stmts = preflightStatements();
  const results = new Map();
  let ran = 0;
  let failed = 0;
  for (const stmt of stmts) {
    const name = checkLabel(stmt);
    try {
      const res = await db.query(stmt);
      ran++;
      if (name) results.set(name, res.rows);
    } catch (error) {
      failed++;
      console.log(`  [${label}] FAILED ${name ?? stmt.slice(0, 40)}: ${String(error.message).split('\n')[0]}`);
    }
  }
  console.log(`  [${label}] statements run: ${ran}, failed: ${failed}`);
  return { results, failed };
}

async function dryRun() {
  console.log('\nT-6.05 dry-run against PGlite (local, no network)\n');

  console.log('A. schema in the OPEN state (001..007 applied, bootstrap grants intact)');
  const open = await buildOpen();
  const openRun = await runPreflight(open, 'open');
  await open.close();

  console.log('\nB. schema with 008 applied');
  const closed = await buildClosed();
  const closedRun = await runPreflight(closed, 'closed');
  await closed.close();

  /* The dry-run is only useful if the queries SEPARATE the two states. */
  console.log('\nC. discrimination — do the checks tell the states apart?');

  const summary = (run) => {
    const q3 = run.results.get('Q3 default-priv authority') ?? [];
    const q8 = run.results.get('Q8 policies') ?? [];
    const q9 = run.results.get('Q9 table grants to non-server') ?? [];
    const q12 = run.results.get('Q12 service_role table privs') ?? [];
    const q14 = run.results.get('Q14 migration 006 verdict') ?? [];
    const q7 = run.results.get('Q7 default acl') ?? [];
    return {
      q3Blocked: q3.filter((r) => r.verdict === 'BLOCKED').length,
      publicPolicies: q8.filter((r) => r.visible_to_public === true).length,
      nonServerTableGrants: q9.length,
      serviceRoleExcess: q12.filter((r) => r.has_excess === true).length,
      q14: q14[0]?.verdict ?? '(missing)',
      defaultAclLeaks: q7.filter((r) => r.leaks_to_non_server === true).length,
    };
  };

  const o = summary(openRun);
  const c = summary(closedRun);

  const row = (name, ov, cv, expectDifferent = true) => {
    const differ = String(ov) !== String(cv);
    const flag = expectDifferent ? (differ ? 'DIFFERS' : 'SAME (problem)') : 'same';
    console.log(`   ${name.padEnd(34)} open=${String(ov).padEnd(28)} closed=${String(cv).padEnd(28)} ${flag}`);
  };

  row('Q3 owners BLOCKED', o.q3Blocked, c.q3Blocked, false);
  row('Q7 default-acl rows leaking', o.defaultAclLeaks, c.defaultAclLeaks);
  row('Q8 policies visible to public', o.publicPolicies, c.publicPolicies);
  row('Q9 table grants to non-server', o.nonServerTableGrants, c.nonServerTableGrants);
  row('Q12 service_role rows with excess', o.serviceRoleExcess, c.serviceRoleExcess);
  row('Q14 migration 006 verdict', o.q14, c.q14);

  const bad = [];
  if (o.publicPolicies !== 9) bad.push(`expected 9 public policies in the open state, saw ${o.publicPolicies}`);
  if (c.publicPolicies !== 0) bad.push(`expected 0 public policies after 008, saw ${c.publicPolicies}`);
  if (!(o.nonServerTableGrants > 0)) bad.push('open state should show non-server table grants');
  if (c.nonServerTableGrants !== 0) bad.push(`expected 0 non-server table grants after 008, saw ${c.nonServerTableGrants}`);
  if (!(o.defaultAclLeaks > 0)) bad.push('open state should show leaking default ACLs');
  if (c.defaultAclLeaks !== 0) bad.push(`expected 0 leaking default ACLs after 008, saw ${c.defaultAclLeaks}`);
  if (!/OPEN/.test(String(o.q14))) bad.push(`006 should read OPEN before it is applied, got "${o.q14}"`);
  if (!/CLOSED/.test(String(c.q14))) bad.push(`006 should read CLOSED once applied, got "${c.q14}"`);

  if (bad.length) {
    console.log('\n   PROBLEMS:');
    for (const b of bad) console.log(`    - ${b}`);
    process.exitCode = 1;
  } else {
    console.log('\n   verdict: every check distinguishes the open state from the sealed state.');
  }

  /* D. Edge states the production readings have to get right. */
  console.log('\nD. edge states');

  const half = await buildHalfApplied();
  const halfRun = await runPreflight(half, 'half-006');
  await half.close();
  const halfQ14 = (halfRun.results.get('Q14 migration 006 verdict') ?? [])[0]?.verdict ?? '(missing)';
  console.log(`   Q14 with 006 only half applied → ${halfQ14}`);
  const halfOk = /OPEN/.test(String(halfQ14));
  console.log(`   ${halfOk ? 'correct: PUBLIC still holds EXECUTE, so 006 is NOT closed' : 'PROBLEM: a half-applied 006 read as closed'}`);

  const noauth = await buildNoAuthority();
  // Become the unprivileged owner so Q1/Q3/Q4 answer for it.
  await noauth.exec(`set role migrator;`);
  const noauthRun = await runPreflight(noauth, 'no-authority');
  await noauth.exec(`reset role;`);
  await noauth.close();

  const q1 = (noauthRun.results.get('Q1 identity') ?? [])[0] ?? {};
  const q3 = noauthRun.results.get('Q3 default-priv authority') ?? [];
  const q4 = noauthRun.results.get('Q4 roles 008 will visit') ?? [];
  const blockedQ3 = q3.filter((r) => r.verdict === 'BLOCKED').map((r) => r.owner_role);
  const blockedQ4 = q4.filter((r) => r.verdict === 'BLOCKED').map((r) => r.owner_role);
  console.log(`   Q1 current_user       → ${q1.current_user_name} (super=${q1.is_superuser})`);
  console.log(`   Q3 BLOCKED owners     → ${blockedQ3.join(', ') || '(none)'}`);
  console.log(`   Q4 BLOCKED owners     → ${blockedQ4.join(', ') || '(none)'}`);
  const authOk = blockedQ3.includes('supabase_admin') && blockedQ4.includes('supabase_admin');
  console.log(
    `   ${authOk
      ? 'correct: the preflight reports supabase_admin as BLOCKED instead of assuming it is fine'
      : 'PROBLEM: an owner with no USAGE was not reported as BLOCKED'}`
  );

  if (!halfOk || !authOk) process.exitCode = 1;
}

const mode = process.argv[2] ?? '--audit';
if (mode === '--audit') {
  audit();
} else if (mode === '--dry-run') {
  const ok = audit();
  if (ok) await dryRun();
  else console.log('\n  dry-run skipped: the SQL is not read-only.');
} else {
  console.log('usage: node tools/qa/preflight-t605.mjs [--audit|--dry-run]');
  process.exitCode = 2;
}
