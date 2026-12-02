/**
 * T-6.10 — infer which migrations are applied, from OBSERVABLE schema facts.
 *
 * There is no reachable migration-history table (`supabase_migrations.schema_migrations`
 * is not exposed over PostgREST), so "was 008 applied?" cannot be read off a
 * ledger. It is instead INFERRED from the objects each migration creates, which
 * the API can be probed for without any write and without any credential beyond
 * the service key the app already uses.
 *
 * Each row below states: what the migration would make true, and how that is
 * observed. INFERENCE IS NOT PROOF for anything the API cannot see — those rows
 * are labelled and reported as BLOCKED rather than guessed.
 */
import fs from 'node:fs';

const env = Object.fromEntries(
  fs
    .readFileSync('/home/nando/teammate-ai/.env.local', 'utf8')
    .split('\n')
    .filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => {
      const i = l.indexOf('=');
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    })
);
const url = env.SUPABASE_URL.replace(/\/+$/, '');
const headers = {
  apikey: env.SUPABASE_SECRET_KEY,
  Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
};

async function get(path) {
  const res = await fetch(`${url}${path}`, { method: 'GET', headers });
  return res;
}

/** Columns a table exposes, via PostgREST OpenAPI (the only catalogue view). */
const spec = await (await get('/rest/v1/')).json();
const tableColumns = (name) => {
  const def = spec?.definitions?.[name] ?? spec?.components?.schemas?.[name];
  return def ? Object.keys(def.properties ?? {}).sort() : null;
};
/** Columns PostgREST marks as required (NOT NULL without a default). */
const tableRequired = (name) => {
  const def = spec?.definitions?.[name] ?? spec?.components?.schemas?.[name];
  return def ? (def.required ?? []).slice().sort() : null;
};

const projCols = tableColumns('projects') ?? [];
const memCols = tableColumns('members') ?? [];
const taskCols = tableColumns('tasks') ?? [];
const memRequired = tableRequired('members') ?? [];

const findings = [];

/* 001 — initial schema: projects/members/tasks exist with their base columns. */
findings.push({
  migration: '001_initial_schema',
  evidence: 'core tables and their base columns are readable through the API',
  ok:
    ['id', 'code', 'title', 'description', 'created_at'].every((c) => projCols.includes(c)) &&
    ['id', 'project_id', 'name', 'role', 'skills', 'capacity', 'preference_score'].every((c) =>
      memCols.includes(c)
    ),
  source: 'observable',
});

/* 002 — projects.deadline DATE. */
findings.push({
  migration: '002_add_deadline',
  evidence: 'projects.deadline is present',
  ok: projCols.includes('deadline'),
  source: 'observable',
});

/* 003 — members.note + member_skills table. */
const memberSkillsCols = tableColumns('member_skills');
findings.push({
  migration: '003_member_profile_fr03',
  evidence: 'members.note present AND member_skills table exposes its five columns',
  ok:
    memCols.includes('note') &&
    memberSkillsCols !== null &&
    ['member_id', 'skill_name', 'skill_level', 'interest_level'].every((c) =>
      memberSkillsCols.includes(c)
    ),
  source: 'observable',
});

/* 004 — members.capacity SET NOT NULL. PostgREST reports required columns, so
 * this IS observable: capacity must appear in `required`. */
findings.push({
  migration: '004_member_capacity_not_null',
  evidence: 'members.capacity is in PostgREST required list (NOT NULL without default)',
  ok: memRequired.includes('capacity'),
  source: 'observable',
  required: memRequired,
});

/* 005 — update_member_profile RPC. PostgREST exposes RPCs as POST paths in the
 * OpenAPI `paths`; presence of the path proves the function exists.
 * NOTE: 006 later restricts EXECUTE, which the spec does not show. */
const paths = Object.keys(spec?.paths ?? {});
const rpcPath = paths.find((p) => p.includes('update_member_profile'));
findings.push({
  migration: '005_atomic_update_member_profile',
  evidence: `RPC path "/rpc/update_member_profile" exposed by PostgREST (found: ${rpcPath ?? 'none'})`,
  ok: Boolean(rpcPath),
  source: 'observable',
});

/* 006 — revokes EXECUTE from anon/authenticated. Privileges are NOT visible
 * through PostgREST's spec, so this is BLOCKED unless an anon probe is possible. */
findings.push({
  migration: '006_restrict_member_profile_rpc',
  evidence: 'EXECUTE privileges are not exposed by PostgREST; requires anon role to test',
  ok: null,
  source: 'BLOCKED',
});

/* 007 — tasks.source/due_date/locked/effort. */
findings.push({
  migration: '007_task_management_fr04',
  evidence: 'tasks has source, due_date, locked, effort',
  ok: ['source', 'due_date', 'locked', 'effort'].every((c) => taskCols.includes(c)),
  source: 'observable',
});

/* 009 — projects.technologies text[]. */
const techDef =
  spec?.definitions?.projects?.properties?.technologies ??
  spec?.components?.schemas?.projects?.properties?.technologies;
findings.push({
  migration: '009_project_technologies',
  evidence: 'projects.technologies present and typed as array',
  ok: projCols.includes('technologies') && techDef?.type === 'array',
  source: 'observable',
});

/* 008 — the hard one. What 008 changes is POLICY roles and table GRANTS.
 * Neither is visible in the OpenAPI spec. The ONE second-order signal is that
 * 008's own body says it is driven by pg_policies; if anon can still read a
 * table, the lockdown did not take effect. Without an anon key that cannot be
 * tested, so this stays BLOCKED — the earlier T-6.09 sessions only ever used the
 * service_role key, which bypasses RLS and therefore CANNOT distinguish 008
 * applied from 008 not applied. */
findings.push({
  migration: '008_lock_down_rls_public_policies',
  evidence:
    'policy roles and grants are invisible to PostgREST; service_role bypasses RLS, ' +
    'so every observation this machine can make is identical with and without 008',
  ok: null,
  source: 'BLOCKED',
});

console.log('migration inference from live schema\n');
for (const f of findings) {
  const verdict = f.ok === null ? 'BLOCKED          ' : f.ok ? 'APPLIED (inferred)' : 'NOT APPLIED      ';
  console.log(`${f.migration.padEnd(38)} ${verdict}  [${f.source}]`);
  console.log(`  evidence: ${f.evidence}`);
}

console.log('\nprojects columns :', projCols.join(', '));
console.log('members required :', memRequired.join(', '));
console.log('member_skills    :', memberSkillsCols ? memberSkillsCols.join(', ') : '(table absent)');
console.log('\nrpc paths:', paths.filter((p) => p.startsWith('/rpc/')).join(', ') || '(none)');

fs.writeFileSync('/tmp/t610-migrations.json', JSON.stringify({ findings }, null, 2));
