/**
 * Ablation K — LIVE (embedding Gemini sungguhan).
 *
 * Mengapa file ini terpisah dari `run_ablation.test.ts`:
 * runner itu sengaja memakai cosine PROXY dan menyatakan ablation live BLOCKED
 * tanpa `GEMINI_API_KEY`. Berkas ini menutup celah tersebut hanya ketika
 * kredensial benar-benar ada, dan tetap SKIP (bukan palsu) ketika tidak ada.
 *
 * Persis seperti runner lain di direktori ini, file ini TIDAK mengubah formula,
 * bobot, R1–R5, atau pemilihan kandidat. Ia hanya membandingkan dua kondisi pada
 * input yang identik:
 *
 *   A. hybrid DENGAN K  → `isFallback: false`, bobot DEFAULT, cosine = embedding asli
 *   B. hybrid TANPA K   → `isFallback: true`,  bobot FALLBACK, cosine diabaikan
 *
 * Metrik: jumlah tugas yang berpindah pemilik, Δ skill coverage, Δ σ beban, Δ fit.
 *
 * Jalankan:
 *   RUN_LIVE_API_TESTS=1 npx vitest run --config eval/vitest.eval.config.ts \
 *     eval/scripts/run_ablation_live.test.ts
 *
 * Output: eval/results/ablation_live.json
 */

import { it, expect, beforeAll } from 'vitest';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { D2_SCENARIOS } from '@/eval/datasets/d2_scenarios';
import type { Member, Task } from '@/lib/scoring/types';

/** Sama seperti suite live lain: tanpa opt-in eksplisit, tidak ada panggilan berbayar/kuota. */
function loadEnvLocal(): void {
  const envPath = join(process.cwd(), '.env.local');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    if (!key || key.startsWith('#')) continue;
    process.env[key] ??= line.slice(i + 1).trim();
  }
}
loadEnvLocal();

const liveOptIn = process.env.RUN_LIVE_API_TESTS === '1';
const hasKey = liveOptIn && Boolean(process.env.GEMINI_API_KEY?.trim());

/*
 * Diimpor secara DINAMIS di dalam `beforeAll`, bukan lewat `import` di puncak
 * berkas.
 *
 * `lib/ai/analyze-task.ts` membaca `process.env.GEMINI_API_KEY` sekali saat modul
 * dievaluasi (`const apiKey = process.env.GEMINI_API_KEY || ''`). Vitest
 * meng-hoist seluruh `import` statis sehingga dieksekusi SEBELUM baris
 * `loadEnvLocal()` di atas berjalan; hasilnya klien Gemini terbangun dengan kunci
 * kosong dan setiap panggilan embedding gagal — yang lalu tertelan `catch` di
 * `embedTexts` dan muncul sebagai "Embedding missing". Impor dinamis di dalam
 * `beforeAll` menjamin `.env.local` sudah terbaca lebih dulu.
 */
let globalAssign: (typeof import('@/lib/scoring/assign'))['globalAssign'];
let computeTaskMemberCosineMap: (typeof import('@/lib/scoring/pipeline'))['computeTaskMemberCosineMap'];
let metricsForRun: (typeof import('@/eval/lib/metrics'))['metricsForRun'];
let DEFAULT_WEIGHTS: (typeof import('@/lib/scoring/constants'))['DEFAULT_WEIGHTS'];
let FALLBACK_WEIGHTS: (typeof import('@/lib/scoring/constants'))['FALLBACK_WEIGHTS'];

beforeAll(async () => {
  ({ globalAssign } = await import('@/lib/scoring/assign'));
  ({ computeTaskMemberCosineMap } = await import('@/lib/scoring/pipeline'));
  ({ metricsForRun } = await import('@/eval/lib/metrics'));
  ({ DEFAULT_WEIGHTS, FALLBACK_WEIGHTS } = await import('@/lib/scoring/constants'));
});

function engineMembers(sc: (typeof D2_SCENARIOS)[number]): Member[] {
  return sc.members.map((m) => ({
    id: m.id,
    name: m.name,
    skills: m.skills,
    interests: m.interests,
    capacity: m.capacity,
  }));
}

function engineTasks(sc: (typeof D2_SCENARIOS)[number]): Task[] {
  return sc.tasks.map((t) => ({
    id: t.id,
    title: t.title,
    description: t.description,
    difficulty: t.difficulty,
    estimated_hours: t.estimated_hours,
    required_skills: t.required_skills,
  }));
}

it.skipIf(!hasKey)(
  'ablation K dengan embedding Gemini nyata',
  async () => {
    interface Row {
      scenarioId: string;
      tasks: number;
      embeddedPairs: number;
      failedPairs: number;
      movedOwners: number;
      coverage: { withK: number; noK: number; delta: number };
      stdDev: { withK: number; noK: number; delta: number };
      fit: { withK: number; noK: number; delta: number };
    }

    const rows: Row[] = [];
    const lockedIds = new Set<string>();

    for (const sc of D2_SCENARIOS) {
      const members = engineMembers(sc);
      const tasks = engineTasks(sc);

      // Embedding sungguhan untuk SETIAP pasangan tugas-anggota skenario ini.
      const { cosineMap, failedPairs } = await computeTaskMemberCosineMap(tasks, members);

      // A. Dengan K: cosine asli + bobot default.
      const resWithK = globalAssign(tasks, members, [], {
        cosineMap,
        weights: { ...DEFAULT_WEIGHTS },
        isFallback: false,
      });
      const mapWithK: Record<string, string> = {};
      for (const a of resWithK.assignments) if (a.primaryMemberId) mapWithK[a.taskId] = a.primaryMemberId;
      const loadsWithK: Record<string, number> = {};
      members.forEach((m) => (loadsWithK[m.id] = 0));
      for (const t of tasks) if (mapWithK[t.id]) loadsWithK[mapWithK[t.id]] += t.estimated_hours;
      const runWithK = {
        method: 'hybrid' as const,
        seed: null,
        repeat: 0,
        assignments: mapWithK,
        loads: loadsWithK,
        idealLoad: resWithK.idealLoad,
      };
      const mWithK = metricsForRun(members, tasks, runWithK, lockedIds);

      // B. Tanpa K: K dihapus, bobot fallback, cosine diabaikan seluruhnya.
      const resNoK = globalAssign(tasks, members, [], {
        weights: { ...FALLBACK_WEIGHTS },
        isFallback: true,
      });
      const mapNoK: Record<string, string> = {};
      for (const a of resNoK.assignments) if (a.primaryMemberId) mapNoK[a.taskId] = a.primaryMemberId;
      const loadsNoK: Record<string, number> = {};
      members.forEach((m) => (loadsNoK[m.id] = 0));
      for (const t of tasks) if (mapNoK[t.id]) loadsNoK[mapNoK[t.id]] += t.estimated_hours;
      const runNoK = {
        method: 'hybrid' as const,
        seed: null,
        repeat: 0,
        assignments: mapNoK,
        loads: loadsNoK,
        idealLoad: resNoK.idealLoad,
      };
      const mNoK = metricsForRun(members, tasks, runNoK, lockedIds);

      const movedOwners = tasks.filter((t) => (mapWithK[t.id] ?? '') !== (mapNoK[t.id] ?? '')).length;

      rows.push({
        scenarioId: sc.id,
        tasks: tasks.length,
        embeddedPairs: Object.values(cosineMap).reduce((n, row) => n + Object.keys(row).length, 0),
        failedPairs: failedPairs.length,
        movedOwners,
        coverage: {
          withK: mWithK.skillCoverage.coverage,
          noK: mNoK.skillCoverage.coverage,
          delta: Number((mWithK.skillCoverage.coverage - mNoK.skillCoverage.coverage).toFixed(4)),
        },
        stdDev: {
          withK: mWithK.loadBalance.stdDev,
          noK: mNoK.loadBalance.stdDev,
          delta: Number((mWithK.loadBalance.stdDev - mNoK.loadBalance.stdDev).toFixed(4)),
        },
        fit: {
          withK: mWithK.fit.fit,
          noK: mNoK.fit.fit,
          delta: Number((mWithK.fit.fit - mNoK.fit.fit).toFixed(4)),
        },
      });
    }

    const mean = (pick: (r: Row) => number) =>
      rows.length ? rows.reduce((s, r) => s + pick(r), 0) / rows.length : 0;

    const summary = {
      scenarios: rows.length,
      totalTasks: rows.reduce((s, r) => s + r.tasks, 0),
      totalEmbeddedPairs: rows.reduce((s, r) => s + r.embeddedPairs, 0),
      totalFailedPairs: rows.reduce((s, r) => s + r.failedPairs, 0),
      meanMovedOwners: mean((r) => r.movedOwners),
      meanCoverageDelta: mean((r) => r.coverage.delta),
      meanStdDevDelta: mean((r) => r.stdDev.delta),
      meanFitDelta: mean((r) => r.fit.delta),
      scenariosWithAnyChange: rows.filter((r) => r.movedOwners > 0).length,
    };

    mkdirSync('eval/results', { recursive: true });
    writeFileSync(
      join('eval/results', 'ablation_live.json'),
      JSON.stringify(
        {
          note:
            'Ablation LIVE dengan embedding Gemini nyata (bukan proxy). Dibandingkan dengan input identik: ' +
            'A = isFallback:false + DEFAULT_WEIGHTS + cosine asli; B = isFallback:true + FALLBACK_WEIGHTS.',
          models: {
            embed: process.env.GEMINI_MODEL_EMBED ?? '(default)',
          },
          summary,
          rows,
        },
        null,
        2
      )
    );

    // Bukti bahwa embedding benar-benar diperoleh: tidak boleh ada pasangan gagal.
    expect(summary.totalEmbeddedPairs).toBeGreaterThan(0);
    expect(summary.totalFailedPairs).toBe(0);
    expect(rows.length).toBe(D2_SCENARIOS.length);

    console.log('[ablation.live] summary:', JSON.stringify(summary));
  },
  600_000
);
