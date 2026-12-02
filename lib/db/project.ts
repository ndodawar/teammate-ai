import { createClient } from '@supabase/supabase-js';
import { randomBytes } from 'crypto';

// Read at call time so a Next.js server that loads env after module init still sees them.
export function getSupabaseClient() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;

  if (!url || !key) {
    throw new Error('SUPABASE_URL or SUPABASE_SECRET_KEY is not set');
  }

  return createClient(url, key);
}

// 12 random bytes render to 24 hex chars, comfortably above PRD's 10-char floor.
export function generateProjectCode(): string {
  return randomBytes(12).toString('hex');
}

/**
 * T-6.09 — does this PostgREST/Supabase error mean "that column does not exist
 * (yet)"?
 *
 * Two different layers report the same fact, and only one of them was expected
 * the first time this code was written:
 *
 *   - PostgREST rejects a write that names a column it does not know about with
 *     `PGRST204` ("Could not find the 'technologies' column of 'projects' in the
 *     schema cache"). This is what a deployment actually returns when a migration
 *     has not run — confirmed against the real instance, not assumed.
 *   - Raw Postgres reports `42703` (`undefined_column`), which is what a direct
 *     SQL connection or an RPC would surface, and what the PGlite migration test
 *     asserts.
 *
 * Both are treated as "the column is absent" so an optional, newly added column
 * can be dropped from a write and the request still succeed. The column NAME is
 * required in the message for the PostgREST case: `PGRST204` is raised for any
 * unknown column, and silently retrying without a column the caller genuinely
 * asked for (say `title`) would turn a real bug into a mysterious not-null error.
 */
export function isMissingColumn(error: unknown, column: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === '42703') return true;
  if (code !== 'PGRST204') return false;
  return typeof message === 'string' && message.includes(`'${column}'`);
}
