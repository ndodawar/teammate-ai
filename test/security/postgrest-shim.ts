/**
 * T-6.01 — a minimal PostgREST-compatible HTTP front end for PGlite.
 *
 * WHY: the strongest available evidence that migration 008 does not break the
 * product is to run the app's *own* route handlers against the locked-down
 * schema. Those handlers talk to Supabase through @supabase/supabase-js, which
 * speaks PostgREST over HTTP and accepts an injected `global.fetch`
 * (supabase-js 2.119, dist/index.mjs: `settings.global.fetch`).
 *
 * So this translates the subset of PostgREST that lib/db/** and app/api/** use
 * into SQL against the PGlite database, and each request runs inside
 * `set local role <role>` so RLS and the GRANTs are actually enforced exactly
 * as they would be on Supabase.
 *
 * SCOPE (deliberately narrow, and it fails loudly outside it):
 *   - verbs: GET, POST, PATCH, DELETE
 *   - filters: eq, neq, in, is, not.is, gte, lte, gt, lt, like (basic)
 *   - select projection: column lists and `*` only. Embedded resource selects
 *     (`select=id,members(*)`) are NOT supported and throw.
 *   - order, limit, plus `Prefer: return=representation|minimal` and
 *     `Accept: application/vnd.pgrst.object+json` (single-object mode).
 *   - upsert (`Prefer: resolution=merge-duplicates`)
 *
 * The role comes from the Authorization/apikey pair the way Supabase's gateway
 * decides it: the secret key is service_role, the publishable key is anon, and
 * anything unrecognised is rejected with 401 before SQL is reached. That last
 * rule is why this shim can be used to prove "anon cannot write" over the same
 * code path the browser would take.
 */
import type { PGlite } from '@electric-sql/pglite';

export interface PostgrestShimOptions {
  db: PGlite;
  /** Value the app should send as SUPABASE_SECRET_KEY (maps to service_role). */
  serviceKey: string;
  /** Value the app should send as the public/anon key (maps to anon). */
  anonKey: string;
  /**
   * Optional: a token the gateway would resolve to `authenticated` (a signed-in
   * user JWT). The app has no sign-in, so nothing sends one today — but the
   * lockdown must hold for that role too, and without a way to present it the
   * shim could only ever test anon.
   */
  authenticatedKey?: string;
}

type Row = Record<string, unknown>;

interface ParsedQuery {
  columns: string;
  orders: string[];
  limit?: number;
  filters: string[];
  values: unknown[];
}

const ALLOWED_VERBS = new Set(['GET', 'POST', 'PATCH', 'DELETE', 'HEAD']);

function roleForKey(key: string | null, opts: PostgrestShimOptions): string | null {
  if (!key) return null;
  if (key === opts.serviceKey) return 'service_role';
  if (key === opts.anonKey) return 'anon';
  if (opts.authenticatedKey && key === opts.authenticatedKey) return 'authenticated';
  return null;
}

function q(text: string): string {
  return `"${text.replace(/"/g, '""')}"`;
}

/** Translate PostgREST query params into a WHERE/ORDER/LIMIT fragment. */
function buildQuery(searchParams: URLSearchParams): ParsedQuery {
  const filters: string[] = [];
  const values: unknown[] = [];
  const orders: string[] = [];
  let limit: number | undefined;
  let columns = '*';

  for (const [rawKey, rawValue] of searchParams.entries()) {
    const key = rawKey;
    const value = rawValue;

    if (key === 'select') {
      if (value.includes('(') || value.includes('!')) {
        throw new Error(`postgrest-shim: embedded select is not supported: ${value}`);
      }
      columns = value
        .split(',')
        .map((c) => c.trim())
        .map((c) => (c === '*' ? '*' : q(c)))
        .join(', ');
      continue;
    }
    if (key === 'order') {
      for (const part of value.split(',')) {
        const [colRaw, ...mods] = part.split('.');
        const dir = mods.includes('desc') ? 'desc' : 'asc';
        const nulls = mods.includes('nullsfirst')
          ? ' nulls first'
          : mods.includes('nullslast')
          ? ' nulls last'
          : '';
        orders.push(`${q(colRaw)} ${dir}${nulls}`);
      }
      continue;
    }
    if (key === 'limit') {
      limit = Number(value);
      if (!Number.isInteger(limit)) throw new Error(`postgrest-shim: bad limit ${value}`);
      continue;
    }
    if (['offset', 'on_conflict', 'columns'].includes(key)) {
      // upsert hints; handled by the caller
      continue;
    }

    // column operator: `col=op.value`  |  `col=not.op.value`
    const dot = value.indexOf('.');
    if (dot === -1) throw new Error(`postgrest-shim: unsupported filter ${key}=${value}`);
    let op = value.slice(0, dot);
    const operand: string = value.slice(dot + 1);
    let negate = false;
    if (op.startsWith('not.')) {
      negate = true;
      op = op.slice(4);
    }
    if (key.startsWith('not.')) {
      negate = true;
    }
    const col = key.startsWith('not.') ? key.slice(4) : key;

    const push = (expr: string, v?: unknown) => {
      filters.push(negate ? `not (${expr})` : expr);
      if (v !== undefined) values.push(v);
    };

    switch (op) {
      case 'eq':
        push(`${q(col)} = $${values.length + 1}`, operand);
        break;
      case 'neq':
        push(`${q(col)} <> $${values.length + 1}`, operand);
        break;
      case 'gte':
        push(`${q(col)} >= $${values.length + 1}`, operand);
        break;
      case 'lte':
        push(`${q(col)} <= $${values.length + 1}`, operand);
        break;
      case 'gt':
        push(`${q(col)} > $${values.length + 1}`, operand);
        break;
      case 'lt':
        push(`${q(col)} < $${values.length + 1}`, operand);
        break;
      case 'is':
        if (operand === 'null') push(`${q(col)} is null`);
        else if (operand === 'true') push(`${q(col)} is true`);
        else if (operand === 'false') push(`${q(col)} is false`);
        else throw new Error(`postgrest-shim: bad is.${operand}`);
        break;
      case 'in':
        push(`${q(col)} = any($${values.length + 1})`, operand.replace(/^\(|\)$/g, '').split(',').map((s) => s.replace(/^"|"$/g, '')));
        break;
      case 'like':
        push(`${q(col)} like $${values.length + 1}`, operand);
        break;
      default:
        throw new Error(`postgrest-shim: unsupported operator ${op}`);
    }
  }

  return { columns, orders, limit, filters, values };
}

function pgErrorStatus(error: { message?: string; code?: string }): number {
  const msg = error.message ?? '';
  if (/permission denied/i.test(msg)) return 401;
  if (/row-level security/i.test(msg)) return 403;
  if (error.code === '23505') return 409;
  if (error.code === '23503') return 409;
  if (error.code === '23514' || error.code === '22P02' || error.code === '23502') return 400;
  if (/violates/i.test(msg)) return 400;
  return 400;
}

export function createPostgrestShim(opts: PostgrestShimOptions) {
  let lastSql = '';
  let lastRole = '';

  async function run<T = Row>(sql: string, values: unknown[] = []): Promise<T[]> {
    lastSql = sql;
    const result = await (opts.db as PGlite).query<T>(sql, values);
    return result.rows as T[];
  }

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers ?? {});
    const method = (init?.method ?? 'GET').toUpperCase();

    if (!ALLOWED_VERBS.has(method)) {
      return json({ message: `postgrest-shim: method ${method} not supported` }, 405);
    }

    // Supabase gateway behaviour: an unknown or missing key never reaches Postgres.
    const apikey = headers.get('apikey');
    const bearer = (headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '') || null;
    const role = roleForKey(apikey, opts) ?? roleForKey(bearer, opts);
    if (!role) {
      return json({ message: 'No API key found in request' }, 401);
    }

    // /rest/v1/<table>  ->  ['rest', 'v1', '<table>']
    const segments = url.pathname.replace(/^\/+|\/+$/g, '').split('/');
    const restIdx = segments.indexOf('rest');
    const table = restIdx >= 0 ? segments[restIdx + 2] : undefined;
    if (!table || !/^[a-z_][a-z0-9_]*$/.test(table)) {
      return json({ message: `postgrest-shim: bad table path ${url.pathname}` }, 404);
    }

    let body: Row | Row[] | null = null;
    if (method !== 'GET' && method !== 'HEAD' && init?.body) {
      const raw = typeof init.body === 'string' ? init.body : String(init.body);
      body = raw ? (JSON.parse(raw) as Row | Row[]) : null;
    }

    const prefer = headers.get('prefer') ?? '';
    const singleObject = (headers.get('accept') ?? '').includes('application/vnd.pgrst.object+json');
    /*
     * `wantsRepresentation` decides between "return rows" and "return nothing".
     * Measured against supabase-js 2.119 (not assumed): a plain
     * `.select()...maybeSingle()` sends no `Accept` and no `Prefer` at all and
     * expects a 200 with a JSON array — maybeSingle() only reduces the array
     * client-side. `.single()` is the one that sets
     * `Accept: application/vnd.pgrst.object+json` and expects a bare object.
     * Treating an unadorned GET as "no representation" answered 204 and made
     * every lookup look empty, which is exactly how this was found.
     */
    const wantsRepresentation =
      method === 'GET' ||
      method === 'HEAD' ||
      prefer.includes('return=representation') ||
      singleObject ||
      method === 'POST' ||
      method === 'PATCH';

    try {
      const parsed = buildQuery(url.searchParams);
      lastRole = role;

      await (opts.db as PGlite).exec(`set role ${role};`);
      let rows: Row[] = [];
      let sql = '';

      if (method === 'GET' || method === 'HEAD') {
        sql =
          `select ${parsed.columns} from public.${q(table)}` +
          (parsed.filters.length ? ` where ${parsed.filters.join(' and ')}` : '') +
          (parsed.orders.length ? ` order by ${parsed.orders.join(', ')}` : '') +
          (parsed.limit !== undefined ? ` limit ${parsed.limit}` : '');
        rows = await run(sql, parsed.values);
      } else if (method === 'POST') {
        const list = Array.isArray(body) ? body : body ? [body] : [];
        const onConflict = url.searchParams.get('on_conflict');
        for (const row of list) {
          const cols = Object.keys(row);
          const placeholders = cols.map((_, i) => `$${i + 1}`);
          const conflictClause = onConflict
            ? ` on conflict (${onConflict.split(',').map(q).join(', ')}) do update set ` +
              cols
                .filter((c) => !onConflict.split(',').includes(c))
                .map((c) => `${q(c)} = excluded.${q(c)}`)
                .join(', ')
            : '';
          sql = `insert into public.${q(table)} (${cols.map(q).join(', ')}) values (${placeholders.join(', ')})${conflictClause} returning *`;
          rows = await run(sql, cols.map((c) => row[c]));
        }
        if (!list.length) rows = [];
      } else if (method === 'PATCH') {
        const fields = Object.keys(body as Row);
        if (parsed.filters.length === 0) {
          throw new Error('postgrest-shim: refusing to PATCH without a filter');
        }
        const setSql = fields.map((f, i) => `${q(f)} = $${i + 1}`).join(', ');
        const shifted = parsed.filters
          .join(' and ')
          .replace(/\$(\d+)/g, (_, n) => `$${Number(n) + fields.length}`);
        sql =
          `update public.${q(table)} set ${setSql} where ${shifted} returning *`;
        rows = await run(sql, [...fields.map((f) => (body as Row)[f]), ...parsed.values]);
      } else if (method === 'DELETE') {
        if (parsed.filters.length === 0) {
          throw new Error('postgrest-shim: refusing to DELETE without a filter');
        }
        sql = `delete from public.${q(table)} where ${parsed.filters.join(' and ')} returning *`;
        rows = await run(sql, parsed.values);
      }

      await (opts.db as PGlite).exec('reset role;');

      if (!wantsRepresentation) {
        return new Response(null, { status: 204 });
      }
      if (singleObject) {
        if (rows.length !== 1) {
          return json(
            { code: 'PGRST116', message: `JSON object requested, multiple (or no) rows returned` },
            rows.length === 0 ? 406 : 406
          );
        }
        return json(rows[0], 200);
      }
      return json(method === 'POST' ? rows : rows, method === 'POST' ? 201 : 200);
    } catch (error) {
      try {
        await (opts.db as PGlite).exec('reset role;');
      } catch {
        /* role may already be reset */
      }
      const err = error as { message?: string; code?: string };
      const status = pgErrorStatus(err);
      return json(
        {
          code: err.code ?? 'SHIMERROR',
          message: err.message ?? String(error),
          details: null,
          hint: null,
        },
        status
      );
    }
  };

  return {
    fetch: fetchImpl as typeof fetch,
    get lastSql() {
      return lastSql;
    },
    get lastRole() {
      return lastRole;
    },
  };
}

function json(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
