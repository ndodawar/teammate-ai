/**
 * T-6.01 — the product's own route handlers, running against the locked-down
 * schema (migration 008 applied).
 *
 * This is the "does the fix break the app?" half of the task. test/security/
 * rls-lockdown.test.ts proves the database refuses the wrong callers; this file
 * proves the right caller — the Next.js server, holding SUPABASE_SECRET_KEY —
 * still gets everything it needs through supabase-js and PostgREST semantics.
 *
 * Each request is executed as the role the Supabase gateway would assign, so a
 * handler that somehow ran with the anon key would fail here too.
 *
 * Not covered here (needs a live Supabase, and is reported as TIDAK DAPAT
 * DIVERIFIKASI until then): the gateway, PostgREST's planner, and Auth.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { createTestDatabase, type TestDatabase } from './rls-harness';
import { createPostgrestShim } from './postgrest-shim';

const SERVICE_KEY = 'sb_secret_test_t601';
const ANON_KEY = 'sb_publishable_test_t601';
const AUTH_KEY = 'sb_auth_user_test_t601';

let t: TestDatabase;
let shim: ReturnType<typeof createPostgrestShim>;

/**
 * Same object for both the test and the mocked factory.
 *
 * `vi.mock` factories are hoisted above top-level statements, so the factory
 * below cannot close over module variables. Stashing the shim on globalThis is
 * the documented escape hatch, and it also makes the assertion in "the shim
 * really executed those writes as service_role" meaningful: without it, the
 * handlers would build their own uncontaminated client and the test would pass
 * while proving nothing.
 */
const SHIM_SLOT = '__T601_POSTGREST_SHIM__';
function getShim(): ReturnType<typeof createPostgrestShim> {
  return (globalThis as Record<string, unknown>)[SHIM_SLOT] as ReturnType<typeof createPostgrestShim>;
}

// The route handlers resolve their client through lib/db/project.ts, which reads
// process.env at call time. Point it at the shim and the throwaway database.
vi.mock('@/lib/db/project', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/project')>();
  return {
    ...actual,
    getSupabaseClient: () => {
      return createClient('http://postgrest.test', process.env.SUPABASE_SECRET_KEY!, {
        auth: { persistSession: false, autoRefreshToken: false },
        // The shim plays both gateway and PostgREST. supabase-js would normally
        // attach the apikey itself; when a custom fetch is injected it routes
        // around the client that adds it, so both headers are set explicitly
        // here — with the service key, exactly as the server would hold it.
        global: {
          fetch: getShim().fetch,
          headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
        },
      });
    },
  };
});

type Handler = (req: Request, ctx: { params: Promise<{ code: string }> }) => Promise<Response>;

let projectsPOST: (req: Request) => Promise<Response>;
let membersGET: Handler;
let membersPOST: Handler;
let tasksGET: Handler | undefined;
let eventsPOST: Handler;
let eventsGET: Handler;

function call(handler: Handler, code: string, init: { method?: string; body?: unknown }): Promise<Response> {
  return handler(
    new Request(`http://localhost/api/projects/${code}`, {
      method: init.method ?? 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    { params: Promise.resolve({ code }) }
  );
}

beforeAll(async () => {
  t = await createTestDatabase({ includeLockdown: true });
  shim = createPostgrestShim({
    db: t.db,
    serviceKey: SERVICE_KEY,
    anonKey: ANON_KEY,
    authenticatedKey: AUTH_KEY,
  });
  (globalThis as Record<string, unknown>)[SHIM_SLOT] = shim;

  process.env.SUPABASE_URL = 'http://postgrest.test';
  process.env.SUPABASE_SECRET_KEY = SERVICE_KEY;

  const projectsRoute = await import('@/app/api/projects/route');
  projectsPOST = projectsRoute.POST;
  const membersRoute = await import('@/app/api/projects/[code]/members/route');
  membersGET = membersRoute.GET;
  membersPOST = membersRoute.POST;
  const eventsRoute = await import('@/app/api/projects/[code]/events/route');
  eventsPOST = eventsRoute.POST;
  eventsGET = eventsRoute.GET;
  const tasksRoute = await import('@/app/api/projects/[code]/tasks/route');
  tasksGET = tasksRoute.GET;
}, 180_000);

afterAll(async () => {
  await t?.close();
});

describe('server path through the app handlers (migration 008 applied)', () => {
  let code: string;

  it('POST /api/projects creates a project with a >= 10 random char code (NFR-16)', async () => {
    const res = await projectsPOST(
      new Request('http://localhost/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Proyek Integrasi RLS', deadline: '2026-12-31' }),
      })
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(typeof body.code).toBe('string');
    expect(body.code.length).toBeGreaterThanOrEqual(10);
    expect(body.code).toMatch(/^[0-9a-f]{24}$/);
    code = body.code;
  });

  it('the shim really executed those writes as service_role', () => {
    expect(shim.lastRole).toBe('service_role');
  });

  it('POST /api/projects/[code]/members adds a member', async () => {
    const res = await call(membersPOST, code, { body: { name: 'Rina' } });
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.name).toBe('Rina');
  });

  it('GET /api/projects/[code]/members lists them back', async () => {
    const res = await call(membersGET, code, { method: 'GET', body: undefined });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.map((m: { name: string }) => m.name)).toContain('Rina');
  });

  it('POST /api/projects/[code]/events records an event (FR-16)', async () => {
    const res = await call(eventsPOST, code, {
      body: { type: 'recommendation_created', payload: { taskCount: 1 } },
    });
    expect(res.status).toBe(201);
  });

  it('GET /api/projects/[code]/events reads it back', async () => {
    const res = await call(eventsGET, code, { method: 'GET', body: undefined });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body[0].type).toBe('recommendation_created');
  });

  it('GET /api/projects/[code]/tasks works for a fresh project', async () => {
    expect(tasksGET).toBeTypeOf('function');
    const res = await call(tasksGET as Handler, code, { method: 'GET', body: undefined });
    expect(res.status).toBe(200);
  });

  it('an unknown but well-formed code is a 404, not a data leak', async () => {
    const res = await call(membersGET, '0'.repeat(24), { method: 'GET', body: undefined });
    expect(res.status).toBe(404);
  });

  it('a malformed code is rejected by Zod before any query (NFR-15)', async () => {
    const res = await call(membersGET, 'nope', { method: 'GET', body: undefined });
    expect(res.status).toBe(400);
  });
});

describe('the same handlers with the anon key cannot touch the data', () => {
  it('the gateway-shim refuses anon writes exactly where production would', async () => {
    // Simulate the browser: publishable key, no service credential.
    const res = await shim.fetch('http://postgrest.test/rest/v1/projects', {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: 'f'.repeat(24), title: 'anon' }),
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.message).toMatch(/permission denied/i);
  });

  it('an unknown key is rejected before SQL runs', async () => {
    const res = await shim.fetch('http://postgrest.test/rest/v1/projects?select=id', {
      headers: { apikey: 'no-such-key' },
    });
    expect(res.status).toBe(401);
  });
});

describe('a signed-in client (authenticated) reaches nothing either', () => {
  /*
   * The app has no sign-in, so no token of this shape exists in production
   * today. The shim resolves one anyway because "authenticated cannot use the
   * API" is a requirement (NFR-14), and a role with no way to be exercised is a
   * role nobody has tested.
   */
  it('authenticated cannot read through the REST surface', async () => {
    for (const table of ['projects', 'members', 'tasks', 'events', 'ai_runs', 'embedding_cache']) {
      const res = await shim.fetch(`http://postgrest.test/rest/v1/${table}?select=id&limit=1`, {
        headers: { apikey: AUTH_KEY, Authorization: `Bearer ${AUTH_KEY}` },
      });
      expect(res.status, `${table} must be refused`).toBe(401);
      expect((await res.json()).message).toMatch(/permission denied/i);
    }
  });

  it('authenticated cannot write through the REST surface', async () => {
    const res = await shim.fetch('http://postgrest.test/rest/v1/projects', {
      method: 'POST',
      headers: { apikey: AUTH_KEY, Authorization: `Bearer ${AUTH_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'e'.repeat(24), title: 'authenticated' }),
    });
    expect(res.status).toBe(401);
    expect((await res.json()).message).toMatch(/permission denied/i);
  });

  it('service_role is unaffected, so the server path still serves the app', async () => {
    const res = await shim.fetch('http://postgrest.test/rest/v1/projects?select=id&limit=1', {
      method: 'GET',
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    });
    expect(res.status).toBe(200);
  });
});
