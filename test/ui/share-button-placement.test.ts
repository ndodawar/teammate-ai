import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { projectPath } from '@/lib/share/project-link';

/**
 * T-6.07 — the share link must point at a page that exists, and the share
 * control must actually be mounted where the audit said it was missing.
 *
 * Why a filesystem test rather than a DOM render: this repo's Vitest runs in the
 * `node` environment (vitest.config.ts), and the component is a client component
 * that needs `window` and `navigator.clipboard`. A jsdom simulation here would
 * produce a pass that says nothing about the deployed page. What *can* be proven
 * cheaply and truthfully is structural: the target route exists, and each page
 * that should render the control does render it. The rendered behaviour is
 * measured separately in a real browser (see docs/STATUS.md T-6.07 evidence).
 *
 * The assertion is on the component being *placed in the actions slot*, not on
 * the string appearing anywhere: a bare import that is never used is exactly the
 * class of mistake this must catch.
 */
const ROOT = process.cwd();

function read(relative: string): string {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

/** Pages that must offer the share control, and why. */
const PAGES_REQUIRING_SHARE = [
  {
    file: 'app/page.tsx',
    why: 'creation success panel — PRD US-01 "Sistem menghasilkan tautan akses proyek"',
    marker: '<ShareProjectLink code={successData.code} variant="panel" />',
  },
  {
    file: 'app/p/[code]/members/members-client.tsx',
    why: 'member roster — the page a share link lands on',
    marker: '<ShareProjectLink code={code} />',
  },
  {
    file: 'app/p/[code]/tasks/tasks-client.tsx',
    why: 'task page — leader is in the workspace, should not have to go home',
    marker: '<ShareProjectLink code={code} />',
  },
  {
    file: 'app/p/[code]/result/result-client.tsx',
    why: 'matrix page — share the result stage without leaving it',
    marker: '<ShareProjectLink code={resolvedCode} />',
  },
  {
    file: 'app/p/[code]/members/[id]/member-profile-client.tsx',
    why: 'profile page — the page an invited member actually lands on',
    marker: '<ShareProjectLink code={code} />',
  },
];

describe('share control placement', () => {
  it.each(PAGES_REQUIRING_SHARE)('$file renders the share control ($why)', ({ file, marker }) => {
    const source = read(file);
    expect(source).toContain(marker);
    // and it must be imported, not referenced by accident
    expect(source).toMatch(/import \{ ShareProjectLink \} from '@\/components\/ui\/share-project-link';/);
  });

  it('no page offers the share control while its code is unresolved', () => {
    // The button must be disabled rather than building `/p//members`; the guard
    // lives in the component, so assert the component still has it.
    const component = read('components/ui/share-project-link.tsx');
    expect(component).toContain('resolveProjectShare');
    expect(component).toContain('disabled={disabled || state');
  });
});

describe('share link targets an existing route', () => {
  it('the entry path resolves to a real page.tsx on disk', () => {
    const code = 'a1b2c3d4e5f60718293a4b5c';
    const routeDir = projectPath(code).replace(/^\/p\/[^/]+/, 'app/p/[code]');
    const pageFile = path.join(ROOT, routeDir, 'page.tsx');
    expect(fs.existsSync(pageFile), `${routeDir}/page.tsx must exist`).toBe(true);
  });

  it('every route the share surface can point at exists', () => {
    for (const segment of ['members', 'tasks', 'result']) {
      const pageFile = path.join(ROOT, 'app/p/[code]', segment, 'page.tsx');
      expect(fs.existsSync(pageFile), `app/p/[code]/${segment}/page.tsx`).toBe(true);
    }
  });

  it('the API link and the UI link are the same route, so they cannot drift', () => {
    // POST /api/projects returns `link: /p/<code>/members`. The share control
    // builds the same path. If either changes, this fails.
    const api = read('app/api/projects/route.ts');
    expect(api).toMatch(/link:\s*`\/p\/\$\{data\.code\}\/members`/);
    expect(projectPath('abc')).toBe('/p/abc/members');
  });
});

describe('no secret can reach the share link', () => {
  it('the component never reads a server secret or the public env', () => {
    const component = read('components/ui/share-project-link.tsx');
    expect(component).not.toMatch(/SUPABASE_SECRET_KEY|service_role|sb_secret_/);
    expect(component).not.toMatch(/process\.env/);
  });

  it('the link module takes origin as an argument instead of reading env', () => {
    const link = read('lib/share/project-link.ts');
    expect(link).not.toMatch(/process\.env/);
    expect(link).not.toMatch(/SUPABASE|apikey/i);
  });
});
