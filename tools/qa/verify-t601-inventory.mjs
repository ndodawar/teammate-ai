/**
 * T-6.01 — privilege inventory of the live project, READ ONLY.
 *
 * Scope: what this machine can actually observe about the deployed database.
 * It sends GET requests only; the read() helper refuses anything else, so the
 * script cannot change data even if edited carelessly later.
 *
 * What it can observe: whether a table is reachable at all with the service key,
 * and whether the gateway requires a key. What it CANNOT observe: pg_policies,
 * table GRANTs, or the RLS flag — PostgREST does not expose the catalogue, and
 * `service_role` bypasses RLS, so it could not tell a locked table from an open
 * one anyway. Those facts stay unverified and are reported as such.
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

const url = env.SUPABASE_URL?.replace(/\/+$/, '');
const key = env.SUPABASE_SECRET_KEY;
if (!url || !key) {
  console.error('missing SUPABASE_URL / SUPABASE_SECRET_KEY');
  process.exit(2);
}

const TABLES = [
  'projects', 'members', 'member_skills', 'tasks', 'recommendations',
  'assignments', 'events', 'embedding_cache', 'ai_runs',
];

const headers = { apikey: key, Authorization: `Bearer ${key}` };

async function read(path) {
  const method = 'GET';
  if (method !== 'GET') throw new Error('T-6.01 inventory is read-only: refusing a non-GET request');
  return fetch(`${url}${path}`, { method, headers });
}

console.log('target host:', new URL(url).host);
console.log('anon key present in .env.local:', Boolean(env.SUPABASE_ANON_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY));

console.log('\n1. service_role reachability per table (read only)');
for (const t of TABLES) {
  const res = await read(`/rest/v1/${t}?select=id&limit=1`);
  console.log(`   ${t.padEnd(16)} http=${res.status}`);
}

console.log('\n2. gateway behaviour without a usable key');
for (const [label, h] of [
  ['no key', {}],
  ['invalid key', { apikey: 'not-a-key' }],
]) {
  const res = await fetch(`${url}/rest/v1/projects?select=id&limit=1`, { method: 'GET', headers: h });
  console.log(`   ${label.padEnd(16)} http=${res.status}`);
}

console.log('\n3. catalogue visibility (expected: not exposed)');
for (const path of ['/rest/v1/pg_policies?select=policyname', '/rest/v1/supabase_migrations.schema_migrations?select=*']) {
  const res = await read(path);
  console.log(`   ${path.padEnd(52)} http=${res.status}`);
}

/*
 * R7 / R8 (T-6.02). Both are facts about GRANTs and default privileges, which
 * PostgREST does not expose. The probes below therefore report what they can
 * and name the limit explicitly — they must not be read as evidence that the
 * live project is locked down.
 */
console.log('\n4. R7 (default privileges) and R8 (service_role excess) — catalogue');
for (const path of ['/rest/v1/pg_default_acl?select=*', '/rest/v1/pg_roles?select=rolname']) {
  const res = await read(path);
  console.log(`   ${path.padEnd(52)} http=${res.status}${res.status === 404 ? '  (not exposed — stays unverified)' : ''}`);
}

console.log('\n5. can the service key TRUNCATE? (R8, behavioural)');
/*
 * A refused TRUNCATE proves the privilege is gone; a successful one would delete
 * every row, so this is NOT attempted against the live project. PostgREST has no
 * TRUNCATE verb, so the question cannot be expressed over HTTP at all. Recorded
 * here so the gap is visible instead of silently assumed closed.
 */
console.log('   not attempted: PostgREST exposes no TRUNCATE, and testing it would destroy data');
