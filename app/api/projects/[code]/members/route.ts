import { NextResponse } from 'next/server';
import { memberSchema, projectCodeSchema } from '@/lib/validation';
import { getSupabaseClient } from '@/lib/db/project';

interface RouteContext {
  params: Promise<{ code: string }>;
}

export async function GET(request: Request, context: RouteContext) {
  const { code } = await context.params;
  if (!projectCodeSchema.safeParse(code).success) {
    return NextResponse.json({ error: 'Kode proyek tidak valid.' }, { status: 400 });
  }

  const supabase = getSupabaseClient();
  const project = await supabase.from('projects').select('id').eq('code', code).maybeSingle();
  if (project.error) {
    console.error('[GET /api/members] lookup', { code, error: project.error });
    return NextResponse.json({ error: 'Gagal memuat anggota.' }, { status: 500 });
  }
  if (!project.data) {
    return NextResponse.json({ error: 'Proyek tidak ditemukan.' }, { status: 404 });
  }

  const members = await supabase
    .from('members')
    // T-6.08 / FR-03: `note` and `capacity` are what the profile screen edits
    // outside of skills, and `member_skills` is fetched below. All three are
    // additive — `id` and `name` keep their meaning, so every existing caller
    // is unaffected — and they exist so the roster can show what was saved
    // instead of asserting it.
    .select('id, name, capacity, note')
    .eq('project_id', project.data.id);

  if (members.error) {
    console.error('[GET /api/members] list', { projectId: project.data.id, error: members.error });
    return NextResponse.json({ error: 'Gagal memuat anggota.' }, { status: 500 });
  }

  const rows = members.data ?? [];

  /*
   * One query for every member's skills, not one per member (the roster is not
   * capped, so a per-row query would be an N+1 by construction). `order` is the
   * insertion order, which is the order the profile screen renders its numbered
   * register in — so the roster and the form agree on what "skill #1" is.
   */
  if (rows.length === 0) return NextResponse.json([]);

  const skills = await supabase
    .from('member_skills')
    .select('member_id, skill_name, skill_level, interest_level')
    .in(
      'member_id',
      rows.map((row) => row.id)
    )
    .order('created_at', { ascending: true });

  if (skills.error) {
    /*
     * A skills failure must not blank the roster: the members themselves loaded
     * fine, and FR-02 (add/see members) is not what broke. The rows are returned
     * without `skills`, which the client renders as "no skills yet" — degraded,
     * not lost. Logged so the inconsistency is visible.
     */
    console.error('[GET /api/members] skills', { projectId: project.data.id, error: skills.error });
    return NextResponse.json(rows);
  }

  const byMember = new Map<string, Array<{ skill_name: string; skill_level: number; interest_level: number }>>();
  for (const skill of skills.data ?? []) {
    const list = byMember.get(skill.member_id) ?? [];
    list.push({
      skill_name: skill.skill_name,
      skill_level: skill.skill_level,
      interest_level: skill.interest_level,
    });
    byMember.set(skill.member_id, list);
  }

  return NextResponse.json(
    rows.map((row) => ({ ...row, skills: byMember.get(row.id) ?? [] }))
  );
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

  const parsed = memberSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Nama anggota wajib diisi, maksimal 60 karakter.' },
      { status: 400 }
    );
  }

  const supabase = getSupabaseClient();
  const project = await supabase.from('projects').select('id').eq('code', code).maybeSingle();
  if (project.error) {
    console.error('[POST /api/members] project lookup', { code, error: project.error });
    return NextResponse.json({ error: 'Gagal menambahkan anggota.' }, { status: 500 });
  }
  if (!project.data) {
    return NextResponse.json({ error: 'Proyek tidak ditemukan.' }, { status: 404 });
  }

  const { id: projectId } = project.data;
  const inserted = await supabase
    .from('members')
    .insert([{ project_id: projectId, name: parsed.data.name.trim() }])
    .select('id, name')
    .single();

  if (inserted.error) {
    console.error('[POST /api/members] insert failed', { projectId, error: inserted.error });
    return NextResponse.json({ error: 'Gagal menambahkan anggota.' }, { status: 500 });
  }

  return NextResponse.json(
    {
      id: inserted.data.id,
      name: inserted.data.name,
      link: `/p/${code}/members`,
    },
    { status: 201 }
  );
}
