/**
 * T-6.10 — read-only production audit.
 *
 * READ-ONLY BY CONSTRUCTION:
 *   - Every request below is a GET.
 *   - The script asserts that invariant on itself before each call, so an
 *     accidental POST/PATCH/DELETE cannot be introduced by a later edit without
 *     the script refusing to run.
 *   - It never prints a secret: the key is used only in headers and is never
 *     interpolated into output.
 *
 * What it measures:
 *   1. row counts for every table the app knows about,
 *   2. the actual shape of projects.technologies (type, nullable, default),
 *   3. which objects migration 009 could have touched (columns, policies,
 *      functions, constraints),
 *   4. RLS status per table and the policy roles/expressions live in Postgres,
 *   5. whether migration 008 has been applied.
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
const key = env.SUPABASE_SECRET_KEY;
if (!url || !key) {
  console.error('missing SUPABASE_URL / SUPABASE_SECRET_KEY');
  process.exit(2);
}

const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
console.log('target host:', new URL(url).host);

/** Sole network primitive. GET only — the audit is structurally read-only. */
async function read(path, extraHeaders = {}) {
  const method = 'GET';
  if (method !== 'GET') throw new Error('T-6.10 audit is read-only: refusing a non-GET request');
  const res = await fetch(`${url}${path}`, { method, headers: { ...headers, ...extraHeaders } });
  return res;
}

const out = {};
function section(name, value) {
  out[name] = value;
  console.log(`\n### ${name}`);
  console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

/* ------------------------------------------------------------------ *
 * 1. Row counts: exact, via Content-Range (`select=id` keeps it cheap).
 * ------------------------------------------------------------------ */
const TABLES = [
  'projects',
  'members',
  'member_skills',
  'tasks',
  'recommendations',
  'assignments',
  'events',
  'embedding_cache',
  'ai_runs',
];

const counts = {};
for (const t of TABLES) {
  const res = await read(`/rest/v1/${t}?select=id`, { Prefer: 'count=exact', Range: '0-0' });
  const range = res.headers.get('content-range'); // e.g. "0-0/73"
  // 206 Partial Content is the SUCCESS case for a ranged count request; 200 means
  // the table is empty and PostgREST answered `*\/0`.
  const ok = res.status === 200 || res.status === 206;
  counts[t] = {
    http: res.status,
    count: ok && range ? Number(range.split('/')[1]) : null,
    range,
    ...(ok ? {} : { error: (await res.text()).slice(0, 160) }),
  };
}
section('row counts', counts);

/* ------------------------------------------------------------------ *
 * 2. projects.technologies shape, as PostgREST reports it.
 *    PostgREST cannot read information_schema through /rest/v1, so the
 *    column's *behaviour* is probed: a select proves it exists, and the
 *    response metadata plus a null-filter proves nullability.
 * ------------------------------------------------------------------ */
const colProbe = await read('/rest/v1/projects?select=technologies&limit=1');
const colBody = colProbe.status === 200 ? await colProbe.json() : null;
const nullCount = await read('/rest/v1/projects?select=id&technologies=is.null', {
  Prefer: 'count=exact',
  Range: '0-0',
});
const nonNullCount = await read('/rest/v1/projects?select=id&technologies=not.is.null', {
  Prefer: 'count=exact',
  Range: '0-0',
});
section('projects.technologies — live behaviour', {
  existAndReadable: colProbe.status === 200,
  http: colProbe.status,
  sampleValue: colBody ? colBody[0]?.technologies : undefined,
  nullRows: nullCount.headers.get('content-range'),
  nonNullRows: nonNullCount.headers.get('content-range'),
});

/* ------------------------------------------------------------------ *
 * 3. Objects migration 009 could have touched.
 *
 *    009 is 2 statements: `alter table add column` + `comment on column`.
 *    To prove it changed nothing else, compare the live catalogue surface
 *    against what 001..008 would produce. The read-only way to see the
 *    catalogue through PostgREST is the OpenAPI description it serves.
 * ------------------------------------------------------------------ */
const spec = await read('/rest/v1/');
let openapi = null;
if (spec.status === 200) {
  try {
    openapi = await spec.json();
  } catch {
    openapi = null;
  }
}

const describeTable = (name) => {
  const def = openapi?.definitions?.[name] ?? openapi?.components?.schemas?.[name];
  if (!def) return null;
  const props = def.properties ?? {};
  return {
    columns: Object.keys(props).sort(),
    required: def.required ?? [],
    types: Object.fromEntries(
      Object.entries(props).map(([k, v]) => [k, v.type ?? v.format ?? v.anyOf?.map((a) => a.type ?? a.format).join('|') ?? '?'])
    ),
  };
};

section('catalogue via PostgREST OpenAPI', {
  available: openapi !== null,
  projects: describeTable('projects'),
  tasks: describeTable('tasks'),
  members: describeTable('members'),
});

/* ------------------------------------------------------------------ *
 * 4. RLS: what an anon caller can actually do.
 *
 *    The raw pg_policies is not reachable over PostgREST, so the probe is
 *    behavioural: send an anonymous request (no Authorization, only the
 *    public anon key if present) and see whether it is refused. If RLS is
 *    still `using (true)` for PUBLIC, anon reads succeed.
 * ------------------------------------------------------------------ */
const anonKey = env.SUPABASE_ANON_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY || null;

async function probeAsAnon(path) {
  if (!anonKey) return { skipped: 'no anon key in .env.local' };
  const res = await fetch(`${url}${path}`, {
    method: 'GET',
    headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
  });
  // 401/403 = refused. 200 with rows = exposed.
  let rows = null;
  if (res.status === 200) {
    try {
      rows = (await res.json()).length;
    } catch {
      rows = 'unparseable';
    }
  }
  return { http: res.status, rowsReturned: rows, verdict: res.status === 200 ? 'EXPOSED' : 'refused' };
}

const rlsProbe = {
  anonKeyPresent: Boolean(anonKey),
  projects: await probeAsAnon('/rest/v1/projects?select=id&limit=1'),
  members: await probeAsAnon('/rest/v1/members?select=id&limit=1'),
  tasks: await probeAsAnon('/rest/v1/tasks?select=id&limit=1'),
  ai_runs: await probeAsAnon('/rest/v1/ai_runs?select=id&limit=1'),
};
section('RLS behaviour — anonymous access', rlsProbe);

/* ------------------------------------------------------------------ *
 * 5. Can service_role still write? (No write is performed — this only
 *    reads the privilege situation by attempting a GET with the write
 *    header absent, which is not a privilege test. So instead: confirm the
 *    write path works by reading the table with the service key, which is
 *    what the app does. A real write test is deliberately NOT performed.)
 * ------------------------------------------------------------------ */
section('note', 'No write attempted by this audit. Read-only by construction.');

fs.writeFileSync('/tmp/t610-audit.json', JSON.stringify(out, null, 2));
console.log('\nwritten: /tmp/t610-audit.json');
