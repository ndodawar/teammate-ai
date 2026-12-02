import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

process.env.SUPABASE_URL ??= 'http://localhost:54321';
process.env.SUPABASE_SECRET_KEY ??= 'test-key';
process.env.GROQ_API_KEY ??= 'gsk_test_key_for_unit_tests';
process.env.GROQ_MODEL_TEXT ??= 'test-model';
process.env.GROQ_BASE_URL ??= 'https://api.groq.test/v1';

/*
 * T-6.09 — `POST /api/projects/[code]/tasks {action:'generate_templates'}`.
 *
 * The provider is stubbed at the `fetch` layer (Groq is called with `fetch`, not
 * an SDK), so these tests exercise the REAL path: prompt build → provider call →
 * JSON parse → Zod validation → outcome. Only the network is fake.
 *
 * The database is stubbed because this suite must never touch production.
 */

let projectRow: { data: unknown; error: unknown };
let aiRunInserts: unknown[] = [];
let projectSelectError: { code: string } | null = null;
/** Columns each `projects` select asked for, in call order. */
let projectSelects: string[] = [];

function stubClient() {
  return {
    from: (table: string) => {
      if (table === 'projects') {
        return {
          select: (columns: string) => ({
            eq: () => ({
              maybeSingle: async () => {
                projectSelects.push(columns);
                /*
                 * `loadGenerationContext` asks for `technologies`; a deployment
                 * without migration 009 answers 42703 and the route retries
                 * without that column. Only the first select fails.
                 */
                if (projectSelectError && columns.includes('technologies')) {
                  return { data: null, error: projectSelectError };
                }
                return projectRow;
              },
            }),
          }),
        };
      }
      if (table === 'ai_runs') {
        return {
          insert: async (row: unknown) => {
            aiRunInserts.push(row);
            return { error: null };
          },
        };
      }
      // tasks
      return {
        select: () => ({
          eq: () => ({
            order: async () => ({ data: [], error: null }),
          }),
        }),
        insert: () => ({
          select: () => ({
            single: async () => ({ data: { id: 'task-1' }, error: null }),
          }),
        }),
      };
    },
  };
}

vi.mock('@/lib/db/project', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/project')>();
  return { ...actual, getSupabaseClient: () => stubClient() };
});

import { POST } from '@/app/api/projects/[code]/tasks/route';

const VALID_CODE = 'a'.repeat(24);

function postRequest(body: unknown, code: string = VALID_CODE) {
  return POST(
    new Request(`http://localhost/api/projects/${code}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ code }) }
  );
}

function generateRequest(code: string = VALID_CODE) {
  return postRequest({ action: 'generate_templates' }, code);
}

/** One valid provider reply. */
function providerReply(tasks: unknown[]) {
  return { choices: [{ message: { content: JSON.stringify({ tasks }) } }] };
}

function validTask(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Merancang skema database akademik',
    description: 'Menyusun tabel mahasiswa, mata kuliah, dan KRS.',
    required_skills: ['desain sistem'],
    effort: 3,
    estimated_hours: 8,
    ...overrides,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  aiRunInserts = [];
  projectSelectError = null;
  projectSelects = [];
  projectRow = {
    data: {
      id: 'proj-1',
      title: 'Sistem Informasi Akademik',
      description: 'Mengelola KRS dan nilai mahasiswa.',
      technologies: ['Laravel', 'MySQL'],
    },
    error: null,
  };
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('generate_templates — jalur AI', () => {
  it('mengembalikan usulan dari konteks proyek dan tidak menyimpan apa pun', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(providerReply([
        validTask(),
        validTask({ title: 'Membangun halaman KRS', description: 'Form pengisian KRS.' }),
      ])), { status: 200 })
    );

    const res = await generateRequest();
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.mode).toBe('ai');
    expect(json.tasks).toHaveLength(2);
    // No id: a proposal is not a task row.
    expect(json.tasks[0]).not.toHaveProperty('id');
  });

  it('mengirim judul, deskripsi, dan teknologi proyek ke prompt', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(providerReply([validTask(), validTask({ title: 'Menguji modul KRS' })])), {
        status: 200,
      })
    );

    await generateRequest();

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    const prompt = body.messages[0].content as string;
    expect(prompt).toContain('Sistem Informasi Akademik');
    expect(prompt).toContain('Mengelola KRS dan nilai mahasiswa');
    expect(prompt).toContain('MySQL');
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  it('hanya memanggil provider satu kali (batas 3 panggilan per proses)', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(providerReply([validTask(), validTask({ title: 'Menguji modul' })])), {
        status: 200,
      })
    );

    await generateRequest();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('mencatat AiRun sebagai success', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(providerReply([validTask(), validTask({ title: 'Menguji modul' })])), {
        status: 200,
      })
    );

    await generateRequest();
    expect(aiRunInserts).toHaveLength(1);
    expect(aiRunInserts[0]).toMatchObject({ project_id: 'proj-1', status: 'success', model: 'test-model' });
  });

  it('menandai usulan yang menyebut teknologi di luar daftar, tanpa membuangnya', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify(
          providerReply([
            validTask({ title: 'Membangun API dengan Express', description: 'Endpoint KRS.' }),
            validTask({ title: 'Menguji modul KRS' }),
          ])
        ),
        { status: 200 }
      )
    );

    const res = await generateRequest();
    const json = await res.json();
    expect(json.mode).toBe('ai');
    expect(json.warnings?.[0]).toContain('express');
  });
});

describe('generate_templates — konteks proyek menentukan template', () => {
  it('proyek tanpa teknologi tidak menyebut teknologi apa pun di prompt', async () => {
    projectRow = {
      data: {
        id: 'proj-1',
        title: 'Website Company Profile',
        description: 'Situs profil perusahaan dengan halaman layanan.',
        technologies: null,
      },
      error: null,
    };
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(providerReply([validTask(), validTask({ title: 'Riset pesaing' })])), {
        status: 200,
      })
    );

    await generateRequest();
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body));
    const prompt = body.messages[0].content as string;
    expect(prompt).toContain('(tidak disebutkan)');
    expect(prompt).toContain('Jangan menganggap proyek membutuhkan backend');
  });

  it('konteks yang berbeda menghasilkan prompt yang berbeda', async () => {
    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify(providerReply([validTask(), validTask({ title: 'Tugas kedua' })])), {
        status: 200,
      })
    );

    await generateRequest();
    const firstPrompt = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).messages[0]
      .content;

    projectRow = {
      data: {
        id: 'proj-2',
        title: 'Aplikasi E-Commerce',
        description: 'Toko online dengan keranjang dan pembayaran.',
        technologies: ['Next.js', 'Stripe'],
      },
      error: null,
    };

    await generateRequest();
    const secondPrompt = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body)).messages[0]
      .content;

    expect(firstPrompt).not.toBe(secondPrompt);
    expect(secondPrompt).toContain('Aplikasi E-Commerce');
    expect(secondPrompt).not.toContain('Sistem Informasi Akademik');
  });
});

describe('generate_templates — output tidak valid tidak disimpan', () => {
  it('menolak effort di luar 1–5 dan mengembalikan fallback tanpa tugas', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(providerReply([validTask({ effort: 9 }), validTask()])), { status: 200 })
    );

    const res = await generateRequest();
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.mode).toBe('fallback');
    expect(json.reason).toBe('invalid-output');
    expect(json.tasks).toEqual([]);
    // Nothing was written to tasks: only the AiRun row exists, marked fallback.
    expect(aiRunInserts).toHaveLength(1);
    expect(aiRunInserts[0]).toMatchObject({ status: 'fallback' });
  });

  it('menolak skill di luar taksonomi', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify(providerReply([validTask({ required_skills: ['React Expert'] }), validTask()])),
        { status: 200 }
      )
    );

    const json = await (await generateRequest()).json();
    expect(json.mode).toBe('fallback');
    expect(json.reason).toBe('invalid-output');
  });

  it('menangani output duplikat: satu dibuang, sisanya tetap dipakai', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify(
          providerReply([
            validTask({ title: 'Merancang skema database' }),
            validTask({ title: 'merancang skema database.' }),
            validTask({ title: 'Membangun halaman KRS', description: 'Form pengisian KRS.' }),
          ])
        ),
        { status: 200 }
      )
    );

    const json = await (await generateRequest()).json();
    expect(json.mode).toBe('ai');
    expect(json.tasks).toHaveLength(2);
  });

  it('menolak batch yang setelah dedup menyisakan satu tugas saja', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify(
          providerReply([
            validTask({ title: 'Merancang skema database' }),
            validTask({ title: 'Merancang skema database' }),
          ])
        ),
        { status: 200 }
      )
    );

    const json = await (await generateRequest()).json();
    expect(json.mode).toBe('fallback');
    expect(json.reason).toBe('invalid-output');
    expect(json.tasks).toEqual([]);
  });

  it('menolak JSON yang tidak dapat diurai', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'bukan json' } }] }), { status: 200 })
    );

    const json = await (await generateRequest()).json();
    expect(json.mode).toBe('fallback');
    expect(json.reason).toBe('provider-unavailable');
    expect(json.tasks).toEqual([]);
  });
});

describe('generate_templates — fallback tanpa provider', () => {
  it('provider error (500) menghasilkan fallback, bukan 5xx', async () => {
    fetchMock.mockResolvedValue(new Response('rate limited', { status: 429 }));

    const res = await generateRequest();
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.mode).toBe('fallback');
    expect(json.reason).toBe('provider-unavailable');
    expect(json.tasks).toEqual([]);
    // The fallback must be recorded in AiRun, per the task's point 8.
    expect(aiRunInserts).toHaveLength(1);
    expect(aiRunInserts[0]).toMatchObject({ status: 'fallback' });
  });

  it('jaringan gagal total juga menjadi fallback', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

    const json = await (await generateRequest()).json();
    expect(json.mode).toBe('fallback');
    expect(json.reason).toBe('provider-unavailable');
  });

  it('pesan fallback tidak mengklaim sebagai hasil AI dan menyebut jalur manual', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 503 }));

    const json = await (await generateRequest()).json();
    expect(json.message).toContain('manual');
    expect(json.message).not.toContain('AI membuat');
  });

  it('konteks terlalu tipis tidak memakai panggilan provider sama sekali', async () => {
    projectRow = {
      data: { id: 'proj-1', title: 'ddd', description: null, technologies: null },
      error: null,
    };

    const res = await generateRequest();
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.mode).toBe('fallback');
    expect(json.reason).toBe('insufficient-context');
    // No AI call, no AiRun row: nothing was attempted.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(aiRunInserts).toHaveLength(0);
  });
});

describe('generate_templates — kompatibilitas dan kode error', () => {
  it('tetap bekerja ketika kolom technologies belum ada (42703)', async () => {
    projectSelectError = { code: '42703' };
    projectSelects = [];
    projectRow = {
      data: { id: 'proj-1', title: 'Sistem Informasi Akademik', description: 'Mengelola KRS.' },
      error: null,
    };
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(providerReply([validTask(), validTask({ title: 'Menguji modul' })])), {
        status: 200,
      })
    );

    const res = await generateRequest();
    const json = await res.json();

    // The route retried without `technologies` instead of failing outright.
    // (The first entry is the route's own `select('id')` project lookup.)
    expect(projectSelects[0]).toBe('id');
    expect(projectSelects[1]).toContain('technologies');
    expect(projectSelects[2]).not.toContain('technologies');
    // ...and generation proceeded with technologies = null ("not specified").
    expect(res.status).toBe(200);
    expect(json.mode).toBe('ai');
    const prompt = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).messages[0].content;
    expect(prompt).toContain('(tidak disebutkan)');
  });

  it('kode proyek tidak valid → 400', async () => {
    const res = await generateRequest('bukan-kode');
    expect(res.status).toBe(400);
  });

  it('proyek tidak ditemukan → 404', async () => {
    projectRow = { data: null, error: null };
    const res = await generateRequest();
    expect(res.status).toBe(404);
  });

  it('action load_templates masih berjalan seperti sebelumnya', async () => {
    const res = await postRequest({ action: 'load_templates' });
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(Array.isArray(json)).toBe(true);
    expect(json).toHaveLength(11);
  });

  it('pembuatan tugas manual masih memakai taskSchema', async () => {
    const res = await postRequest({
      title: 'Tugas manual',
      description: 'Deskripsi tugas manual.',
      effort: 2,
      estimated_hours: 4,
      required_skills: ['pengujian'],
    });
    expect(res.status).toBe(201);
  });

  it('tugas manual tanpa deskripsi tetap ditolak', async () => {
    const res = await postRequest({
      title: 'Tugas manual',
      effort: 2,
      estimated_hours: 4,
      required_skills: ['pengujian'],
    });
    expect(res.status).toBe(400);
  });
});
