/**
 * T-6.01 — "Supabase is server-only" as an executable rule.
 *
 * NFR-14 is about what anon and authenticated can reach. Revoking their
 * privileges only holds if nothing in the browser ever needs them: the moment a
 * client component imported the Supabase client, someone would be tempted to
 * re-grant a privilege to make that component work. This file makes that
 * temptation visible as a failing test instead of a silent re-open.
 *
 * It reads the source tree, not the database, so it also catches the case a
 * database test cannot see: a client bundle that ships the secret key.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();
const SOURCE_DIRS = ['app', 'components', 'lib'];

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.next') continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const ALL_FILES = SOURCE_DIRS.flatMap((d) => walk(path.join(ROOT, d)));
const CLIENT_FILES = ALL_FILES.filter((f) =>
  /^\s*['"]use client['"]/m.test(fs.readFileSync(f, 'utf8'))
);

describe('Supabase access never reaches the browser', () => {
  it('found client components to check (guards against a vacuous pass)', () => {
    expect(CLIENT_FILES.length).toBeGreaterThan(10);
  });

  it('no client component imports @supabase/supabase-js', () => {
    const offenders = CLIENT_FILES.filter((f) =>
      /from\s+['"]@supabase\/supabase-js['"]/.test(fs.readFileSync(f, 'utf8'))
    );
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([]);
  });

  it('no client component imports the server DB helper', () => {
    const offenders = CLIENT_FILES.filter((f) =>
      /from\s+['"]@\/lib\/db/.test(fs.readFileSync(f, 'utf8'))
    );
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([]);
  });

  it('no client component reads a SUPABASE_* variable', () => {
    const offenders = CLIENT_FILES.filter((f) => /SUPABASE_/.test(fs.readFileSync(f, 'utf8')));
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([]);
  });

  it('no source file reads a NEXT_PUBLIC_* variable', () => {
    // A NEXT_PUBLIC_ prefix inlines the value into the bundle. None exists, and
    // none may: the only database credential is the secret.
    const offenders = ALL_FILES.filter((f) => {
      const source = fs.readFileSync(f, 'utf8');
      // Ignore comments that merely explain the rule.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      return /NEXT_PUBLIC_/.test(code);
    });
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([]);
  });

  it('only the server-side DB module constructs a Supabase client', () => {
    const constructors = ALL_FILES.filter((f) => /createClient\s*\(/.test(fs.readFileSync(f, 'utf8')));
    expect(constructors.map((f) => path.relative(ROOT, f))).toEqual(['lib/db/project.ts']);
  });

  it('the secret is read from a server-only variable, never a public one', () => {
    const source = fs.readFileSync(path.join(ROOT, 'lib/db/project.ts'), 'utf8');
    expect(source).toMatch(/process\.env\.SUPABASE_SECRET_KEY/);
    expect(source).not.toMatch(/NEXT_PUBLIC_/);
  });
});
