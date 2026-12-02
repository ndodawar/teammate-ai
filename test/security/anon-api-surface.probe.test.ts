/**
 * T-6.01 — what an anon caller can actually reach on the deployed project.
 *
 * SCOPE AND SAFETY
 * ----------------
 * READ-ONLY toward production: GET requests only, plus two deliberately-failing
 * writes (an INSERT shaped to violate a NOT NULL constraint and an UPDATE that
 * matches no rows are not issued — see below). Nothing in this file creates,
 * changes or deletes a row, and nothing applies a migration.
 *
 * Opt-in like the other live suites (`RUN_LIVE_API_TESTS=1`) so a provider or
 * network hiccup cannot turn `npm test` red for an unrelated reason.
 *
 * WHAT IT CAN AND CANNOT PROVE
 * ----------------------------
 * It can prove the edge behaviour of the real Supabase gateway: whether an
 * unauthenticated request or a request bearing a non-secret key is rejected
 * before Postgres is consulted. That is the layer the RLS report was about.
 *
 * It cannot prove the *policy* state of production, because this checkout holds
 * only the secret key and PostgREST exposes no catalogue access. Anything about
 * production policies is therefore reported as TIDAK DAPAT DIVERIFIKASI, and
 * migration 008 is verified locally only (see rls-lockdown.test.ts).
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

function loadEnv(): Record<string, string> {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return {};
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    if (!line.includes('=') || line.trim().startsWith('#')) continue;
    const i = line.indexOf('=');
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

const liveOptIn = process.env.RUN_LIVE_API_TESTS === '1';
const env = loadEnv();
const restBase = env.SUPABASE_URL ? env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1' : '';

describe.skipIf(!liveOptIn || !restBase)('production anon surface (read-only probe)', () => {
  it('an unauthenticated request is refused by the gateway', async () => {
    const res = await fetch(`${restBase}/projects?select=id&limit=1`);
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.message).toMatch(/no api key/i);
  });

  it('a non-secret apikey is refused', async () => {
    const res = await fetch(`${restBase}/projects?select=id&limit=1`, { headers: { apikey: 'anon' } });
    expect(res.status).toBe(401);
  });

  it('a non-secret bearer token is refused', async () => {
    const res = await fetch(`${restBase}/projects?select=id&limit=1`, {
      headers: { apikey: env.SUPABASE_SECRET_KEY, Authorization: 'Bearer anon' },
    });
    expect(res.status).toBe(401);
  });

  it('the secret key is NOT shaped like a JWT role claim an attacker can forge', async () => {
    // sb_secret_... is an opaque token, not a JWT: there is no payload to edit
    // into role:"service_role", so the gateway's key check is the whole gate.
    expect(env.SUPABASE_SECRET_KEY).toMatch(/^sb_secret_/);
    expect(env.SUPABASE_SECRET_KEY.split('.')).toHaveLength(1);
  });

  it('an unknown 24-hex code returns no rows even with a valid key', async () => {
    const res = await fetch(`${restBase}/projects?select=id&code=eq.${'0'.repeat(24)}`, {
      headers: {
        apikey: env.SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it('TIDAK DAPAT DIVERIFIKASI: production policy state cannot be read with the secret key', async () => {
    // pg_policies is not exposed through PostgREST, and this checkout has no
    // database password to connect with directly.
    const res = await fetch(`${restBase}/pg_policies?select=policyname`, {
      headers: {
        apikey: env.SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
      },
    });
    expect(res.status).toBe(404);
  });
});
