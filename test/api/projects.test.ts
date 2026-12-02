import { describe, it, expect, vi, beforeEach } from 'vitest';

const queryChain = {
  from: vi.fn(),
  insert: vi.fn(),
  select: vi.fn(),
  single: vi.fn(),
};

// Replace the client factory; tests never reach the network or a real database.
vi.mock('@/lib/db/project', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/project')>();
  return { ...actual, getSupabaseClient: () => queryChain };
});

import { POST } from '@/app/api/projects/route';
import { projectSchema } from '@/lib/validation';
import { generateProjectCode } from '@/lib/db/project';

function respondWith(result: { data: unknown; error: unknown }) {
  queryChain.single.mockResolvedValueOnce(result);
}

function postRequest(body: unknown) {
  return new Request('http://localhost/api/projects', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const validPayload = { title: 'Tugas Kelompok', deadline: '2026-12-31' };

describe('FR-01: project schema', () => {
  it('accepts a title and a YYYY-MM-DD deadline', () => {
    expect(projectSchema.safeParse(validPayload).success).toBe(true);
  });

  it('rejects an empty title', () => {
    expect(projectSchema.safeParse({ ...validPayload, title: '' }).success).toBe(false);
  });

  it('rejects a title above 100 characters', () => {
    expect(projectSchema.safeParse({ ...validPayload, title: 'a'.repeat(101) }).success).toBe(false);
  });

  it('rejects an ISO datetime string', () => {
    expect(projectSchema.safeParse({ ...validPayload, deadline: '2026-12-31T23:59:59.000Z' }).success).toBe(false);
  });

  it('rejects invalid calendar date 2026-02-30', () => {
    expect(projectSchema.safeParse({ ...validPayload, deadline: '2026-02-30' }).success).toBe(false);
  });

  it('rejects unknown system fields such as code and id', () => {
    const parsed = projectSchema.safeParse({ ...validPayload, code: 'forced', id: 'forced' });
    expect(parsed.success).toBe(true);
    /*
     * T-6.09 adds two OPTIONAL context fields. They are part of the accepted
     * contract now, so they appear in the parsed output (as null when omitted) —
     * `code` and `id` must still be dropped.
     */
    expect(parsed.success && Object.keys(parsed.data)).toEqual([
      'title',
      'deadline',
      'technologies',
      'description',
    ]);
    expect(parsed.success && parsed.data).not.toHaveProperty('code');
    expect(parsed.success && parsed.data).not.toHaveProperty('id');
  });
});

describe('T-6.09: konteks proyek untuk generasi template', () => {
  it('menerima proyek tanpa teknologi dan menyimpannya sebagai null', () => {
    const parsed = projectSchema.safeParse({ ...validPayload, technologies: [] });
    expect(parsed.success && parsed.data.technologies).toBeNull();
  });

  it('menormalkan label teknologi: trim, buang kosong, dedup tanpa peduli huruf besar-kecil', () => {
    const parsed = projectSchema.safeParse({
      ...validPayload,
      technologies: ['  Next.js  ', 'next.js', '', 'PostgreSQL'],
    });
    expect(parsed.success && parsed.data.technologies).toEqual(['Next.js', 'PostgreSQL']);
  });

  it('membatasi jumlah dan panjang label teknologi', () => {
    const tooMany = Array.from({ length: 13 }, (_, i) => `Teknologi ${i}`);
    expect(projectSchema.safeParse({ ...validPayload, technologies: tooMany }).success).toBe(false);
    expect(
      projectSchema.safeParse({ ...validPayload, technologies: ['x'.repeat(41)] }).success
    ).toBe(false);
  });

  it('menolak tipe yang salah alih-alih diam-diam mengabaikannya', () => {
    expect(projectSchema.safeParse({ ...validPayload, technologies: 'Next.js' }).success).toBe(false);
    expect(projectSchema.safeParse({ ...validPayload, technologies: [42] }).success).toBe(false);
  });

  it('menerima deskripsi proyek dan mengubah string kosong menjadi null', () => {
    const withText = projectSchema.safeParse({
      ...validPayload,
      description: '  Sistem informasi akademik.  ',
    });
    expect(withText.success && withText.data.description).toBe('Sistem informasi akademik.');

    const blank = projectSchema.safeParse({ ...validPayload, description: '   ' });
    expect(blank.success && blank.data.description).toBeNull();
  });

  it('membatasi panjang deskripsi proyek', () => {
    expect(
      projectSchema.safeParse({ ...validPayload, description: 'x'.repeat(601) }).success
    ).toBe(false);
  });
});

describe('FR-01: project code generator', () => {
  it('produces at least 10 characters', () => {
    expect(generateProjectCode().length).toBeGreaterThanOrEqual(10);
  });
});

describe('FR-01: POST /api/projects', () => {
  beforeEach(() => {
    queryChain.from.mockReset().mockReturnValue(queryChain);
    queryChain.insert.mockReset().mockReturnValue(queryChain);
    queryChain.select.mockReset().mockReturnValue(queryChain);
    queryChain.single.mockReset();
  });

  it('inserts title, deadline and generated code, then returns the members link', async () => {
    respondWith({
      data: { id: 'p1', title: 'Tugas Kelompok', deadline: '2026-12-31', code: 'abc123456789' },
      error: null,
    });

    const res = await POST(postRequest(validPayload));
    const json = await res.json();

    expect(res.status).toBe(201);
    expect(json).toEqual({
      id: 'p1',
      title: 'Tugas Kelompok',
      deadline: '2026-12-31',
      code: 'abc123456789',
      link: '/p/abc123456789/members',
    });
    expect(queryChain.from).toHaveBeenCalledWith('projects');
    expect(queryChain.insert).toHaveBeenCalledWith([
      { title: 'Tugas Kelompok', deadline: validPayload.deadline, code: expect.stringMatching(/^[0-9a-f]{24}$/) },
    ]);
  });

  it('returns 400 and never inserts when validation fails', async () => {
    const res = await POST(postRequest({ ...validPayload, title: '' }));

    expect(res.status).toBe(400);
    expect(queryChain.from).not.toHaveBeenCalled();
    expect(queryChain.insert).not.toHaveBeenCalled();
  });

  it('returns 500 instead of throwing when the deadline column is missing (42703)', async () => {
    respondWith({
      data: null,
      error: { code: '42703', message: 'column "deadline" of relation "projects" does not exist' },
    });

    const res = await POST(postRequest(validPayload));
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(JSON.stringify(json)).not.toContain('deadline');
  });

  it('returns 409 when the code collides with the unique constraint', async () => {
    respondWith({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } });

    const res = await POST(postRequest(validPayload));
    const json = await res.json();

    expect(res.status).toBe(409);
    expect(json.error).toBeDefined();
    expect(JSON.stringify(json)).not.toContain('duplicate key');
  });

  /* T-6.09 — the optional project context travels to the insert. */

  it('menyimpan deskripsi dan teknologi ketika dikirim', async () => {
    respondWith({
      data: { id: 'p1', title: 'Tugas Kelompok', deadline: '2026-12-31', code: 'abc123456789' },
      error: null,
    });

    const res = await POST(
      postRequest({
        ...validPayload,
        description: 'Sistem informasi akademik.',
        technologies: ['Next.js', 'PostgreSQL'],
      })
    );

    expect(res.status).toBe(201);
    expect(queryChain.insert).toHaveBeenCalledWith([
      {
        title: 'Tugas Kelompok',
        deadline: validPayload.deadline,
        code: expect.stringMatching(/^[0-9a-f]{24}$/),
        description: 'Sistem informasi akademik.',
        technologies: ['Next.js', 'PostgreSQL'],
      },
    ]);
  });

  it('tidak mengirim field opsional yang kosong, sehingga kolomnya tetap NULL', async () => {
    respondWith({
      data: { id: 'p1', title: 'Tugas Kelompok', deadline: '2026-12-31', code: 'abc123456789' },
      error: null,
    });

    await POST(postRequest({ ...validPayload, description: '', technologies: [] }));

    const inserted = queryChain.insert.mock.calls[0][0][0] as Record<string, unknown>;
    expect(inserted).not.toHaveProperty('description');
    expect(inserted).not.toHaveProperty('technologies');
  });

  it('tetap membuat proyek ketika kolom technologies belum ada (42703)', async () => {
    // First insert fails on the new column, the retry drops it.
    queryChain.single
      .mockResolvedValueOnce({
        data: null,
        error: { code: '42703', message: 'column "technologies" does not exist' },
      })
      .mockResolvedValueOnce({
        data: { id: 'p1', title: 'Tugas Kelompok', deadline: '2026-12-31', code: 'abc123456789' },
        error: null,
      });

    const res = await POST(
      postRequest({ ...validPayload, technologies: ['Next.js'], description: 'Deskripsi.' })
    );

    expect(res.status).toBe(201);
    expect(queryChain.insert).toHaveBeenCalledTimes(2);
    const retry = queryChain.insert.mock.calls[1][0][0] as Record<string, unknown>;
    expect(retry).not.toHaveProperty('technologies');
    // The description column predates migration 009, so it is kept.
    expect(retry).toHaveProperty('description', 'Deskripsi.');
  });
});
