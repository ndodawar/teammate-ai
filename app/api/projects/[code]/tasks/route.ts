import { NextResponse } from 'next/server';
import { projectCodeSchema, taskSchema } from '@/lib/validation';
import { getSupabaseClient, isMissingColumn } from '@/lib/db/project';
import { TASK_TEMPLATES } from '@/lib/constants/task-templates';
import { generateTaskTemplates } from '@/lib/ai/generate-task-templates';
import type { FallbackReason, ProjectContext } from '@/lib/ai/task-template-schema';

interface RouteContext {
  params: Promise<{ code: string }>;
}

/**
 * T-6.09 — messages for a generation that produced no proposals.
 *
 * Each reason gets its own sentence because the user's next action differs:
 * `insufficient-context` asks them to describe the project, the other two say the
 * AI is unavailable and point at the manual path. None of them claim to be AI
 * output, and none of them invent tasks to fill the gap.
 */
const FALLBACK_MESSAGES: Record<FallbackReason, string> = {
  'insufficient-context':
    'Konteks proyek masih terlalu sedikit untuk menyusun template. Tambahkan deskripsi proyek atau teknologi yang dipakai, lalu coba lagi. Anda juga tetap bisa menambah tugas secara manual.',
  'provider-unavailable':
    'AI sedang tidak dapat dihubungi, jadi tidak ada usulan template yang dibuat. Tidak ada tugas yang disimpan. Anda tetap bisa menambah tugas secara manual, atau memuat katalog template lama.',
  'invalid-output':
    'Usulan dari AI tidak lolos validasi, sehingga dibuang seluruhnya dan tidak ada tugas yang disimpan. Anda dapat mencoba lagi, menambah tugas manual, atau memuat katalog template lama.',
};

export async function GET(request: Request, context: RouteContext) {
  const { code } = await context.params;
  if (!projectCodeSchema.safeParse(code).success) {
    return NextResponse.json({ error: 'Kode proyek tidak valid.' }, { status: 400 });
  }

  const supabase = getSupabaseClient();
  const project = await supabase.from('projects').select('id').eq('code', code).maybeSingle();
  if (project.error) {
    console.error('[GET /api/tasks] project lookup', { code, error: project.error });
    return NextResponse.json({ error: 'Gagal memuat daftar tugas.' }, { status: 500 });
  }
  if (!project.data) {
    return NextResponse.json({ error: 'Proyek tidak ditemukan.' }, { status: 404 });
  }

  const tasks = await supabase
    .from('tasks')
    .select('id, project_id, title, description, effort, difficulty, estimated_hours, required_skills, due_date, locked, source, created_at')
    .eq('project_id', project.data.id)
    .order('created_at', { ascending: true });

  if (tasks.error) {
    console.error('[GET /api/tasks] list failed', { projectId: project.data.id, error: tasks.error });
    return NextResponse.json({ error: 'Gagal memuat daftar tugas.' }, { status: 500 });
  }

  return NextResponse.json(tasks.data ?? []);
}

export async function POST(request: Request, context: RouteContext) {
  const { code } = await context.params;
  if (!projectCodeSchema.safeParse(code).success) {
    return NextResponse.json({ error: 'Kode proyek tidak valid.' }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body request harus berupa JSON.' }, { status: 400 });
  }

  const supabase = getSupabaseClient();
  const project = await supabase.from('projects').select('id').eq('code', code).maybeSingle();
  if (project.error) {
    console.error('[POST /api/tasks] project lookup', { code, error: project.error });
    return NextResponse.json({ error: 'Gagal memproses tugas.' }, { status: 500 });
  }
  if (!project.data) {
    return NextResponse.json({ error: 'Proyek tidak ditemukan.' }, { status: 404 });
  }

  const { id: projectId } = project.data;

  // Handle template catalog retrieval (returns drafts without DB insertion)
  if (typeof body === 'object' && body !== null && (body as { action?: string }).action === 'load_templates') {
    const templateDrafts = TASK_TEMPLATES.map((tmpl) => ({
      template_id: tmpl.id,
      title: tmpl.title,
      description: tmpl.description,
      effort: 3,
      required_skills: [],
      due_date: null,
      locked: false,
      source: 'template',
    }));

    return NextResponse.json(templateDrafts, { status: 200 });
  }

  /*
   * T-6.09 — context-aware generation from the project's own title, description
   * and technologies.
   *
   * Deliberately NOT a 4th body field that the client can set: the context is
   * read from the stored project row, so the proposals always describe the
   * project that exists. A client-supplied title could be used to steer the model
   * into producing any tasks it liked.
   *
   * The project row is re-read here (NOT the limited `select('id')` above) because
   * this branch needs the context columns. `technologies` and `deadline` may be
   * absent on an older deployment that has not run migration 009, so the select
   * degrades: see `loadGenerationContext`.
   *
   * Nothing is written to `tasks` here. Proposals are returned as drafts and the
   * existing `taskSchema` path below is what persists them, one confirmed task at
   * a time — "jangan menyimpan tugas sebelum pengguna mengonfirmasi".
   */
  if (typeof body === 'object' && body !== null && (body as { action?: string }).action === 'generate_templates') {
    const contextResult = await loadGenerationContext(code);
    if (!contextResult.ok) {
      return NextResponse.json({ error: contextResult.error }, { status: contextResult.status });
    }

    const { outcome, aiRun } = await generateTaskTemplates(contextResult.context, {
      projectId,
      signal: request.signal,
    });

    if (outcome.mode === 'fallback') {
      /*
       * 200, not 5xx: the request was understood and the answer is "here is what
       * you can do instead". A 5xx would make the client render a generic network
       * error and hide the actionable sentence. The body is shaped so the client
       * cannot mistake it for AI output: `mode` is explicit and `tasks` is empty.
       */
      return NextResponse.json(
        {
          mode: 'fallback' as const,
          reason: outcome.reason,
          message: FALLBACK_MESSAGES[outcome.reason],
          tasks: [],
          ai_run: aiRun,
        },
        { status: 200 }
      );
    }

    const { warnings } = outcome as { warnings?: string[] };
    return NextResponse.json({
      mode: 'ai' as const,
      tasks: outcome.tasks,
      ...(warnings && warnings.length > 0 ? { warnings } : {}),
      ai_run: aiRun,
    });
  }

  // Handle manual task creation
  const parsed = taskSchema.safeParse(body);
  if (!parsed.success) {
    const firstError = parsed.error.issues[0]?.message || 'Data tugas tidak valid.';
    return NextResponse.json({ error: firstError }, { status: 400 });
  }

  const taskData = parsed.data;
  const effortValue = taskData.effort;

  const inserted = await supabase
    .from('tasks')
    .insert([
      {
        project_id: projectId,
        title: taskData.title,
        description: taskData.description ?? null,
        effort: effortValue,
        difficulty: effortValue,
        estimated_hours: taskData.estimated_hours,
        required_skills: taskData.required_skills ?? [],
        due_date: taskData.due_date ?? null,
        locked: taskData.locked ?? false,
        source: taskData.source ?? 'manual',
      },
    ])
    .select('id, project_id, title, description, effort, difficulty, estimated_hours, required_skills, due_date, locked, source, created_at')
    .single();

  if (inserted.error) {
    console.error('[POST /api/tasks] insert failed', { projectId, error: inserted.error });
    return NextResponse.json({ error: 'Gagal membuat tugas.' }, { status: 500 });
  }

  return NextResponse.json(inserted.data, { status: 201 });
}

type GenerationContextResult =
  | { ok: true; context: ProjectContext }
  | { ok: false; status: number; error: string };

/**
 * Reads the project context the generator is allowed to use.
 *
 * `projects.technologies` arrives with migration 009. Production runs its own
 * migration process, and this task forbids changing the production database, so
 * the route must work on a deployment where the column does not exist yet: the
 * first select asks for everything, and on a `42703` (undefined_column) it falls
 * back to the columns every version has. Without that, deploying this route
 * before the migration would break task generation entirely with a 500.
 *
 * A missing column yields `technologies: null` — "not specified" — which is the
 * same state as an owner who left the field blank. It never silently means "no
 * technologies": the generator treats null as unknown.
 */
async function loadGenerationContext(code: string): Promise<GenerationContextResult> {
  const supabase = getSupabaseClient();

  const full = await supabase
    .from('projects')
    .select('id, title, description, technologies')
    .eq('code', code)
    .maybeSingle();

  let row = full.data as
    | { id: string; title: string; description: string | null; technologies?: string[] | null }
    | null;
  let error = full.error;

  if (error && isMissingColumn(error, 'technologies')) {
    const minimal = await supabase
      .from('projects')
      .select('id, title, description')
      .eq('code', code)
      .maybeSingle();
    row = minimal.data as typeof row;
    error = minimal.error;
  }

  if (error) {
    console.error('[POST /api/tasks] generation context lookup', { code, error });
    return { ok: false, status: 500, error: 'Gagal memuat konteks proyek.' };
  }
  if (!row) {
    return { ok: false, status: 404, error: 'Proyek tidak ditemukan.' };
  }

  return {
    ok: true,
    context: {
      title: row.title,
      description: row.description ?? null,
      technologies: row.technologies ?? null,
    },
  };
}
