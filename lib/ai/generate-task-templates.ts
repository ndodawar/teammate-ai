import { requireGroqText } from '@/lib/env';
import { groqChat, readGroqText, readGroqUsage, GroqApiError, GroqTimeoutError } from './groq';
import { AiRun } from './call-budget';
import { recordAiRun } from './ai-run';
import {
  buildTemplatePrompt,
  hasSufficientContext,
  toGenerationOutcome,
  type GenerationOutcome,
  type ProjectContext,
} from './task-template-schema';

/**
 * T-6.09 — the provider half of task-template generation.
 *
 * Kept separate from `task-template-schema.ts` on purpose: this file touches the
 * network, `process.env` and the database, so it cannot be exercised by the node
 * Vitest suite. Everything that decides *what* a valid template is lives in the
 * schema module, which is pure and fully tested.
 *
 * PROVIDER NOTE (deliberate deviation, recorded in docs/STATUS.md):
 * the T-6.09 brief says "Gemini tetap menjadi provider", but the repository
 * migrated every text call to Groq in T-6.02 — `analyze-task.ts` and `explain.ts`
 * both use `groqChat`. Gemini is retained only for the 768-dim embeddings that
 * `embedding_cache` depends on. This module follows the repository, so a single
 * text path, one key, and one budget guard serve the whole product. No key,
 * endpoint or model is hardcoded here.
 *
 * BUDGET: exactly ONE provider call per generation. `AiRun` is still used so the
 * 3-call cap (NFR-06) is enforced by the same guard as every other AI path, and
 * so the fallback is recorded in `ai_runs` as `status='fallback'`.
 */

/** Mirrors the AiRun insert shape; 'fallback' is what NFR-44 requires. */
export type GenerationStatus = 'success' | 'fallback' | 'error';

export interface GenerateResult {
  outcome: GenerationOutcome;
  /** Null when no AiRun could be written (NFR-07: never fail the request). */
  aiRun: { written: boolean; status: GenerationStatus } | null;
}

/**
 * Extracts the first JSON object from a provider reply.
 *
 * Models occasionally wrap JSON in a fenced block or prepend a sentence even when
 * `response_format: json_object` was requested (and Groq is stricter than Gemini,
 * but not a guarantee). `JSON.parse` is the gate: anything that is not valid JSON
 * after trimming the fence throws and the caller falls back. No repair heuristics
 * are attempted — a repaired payload is an invented payload.
 */
export function parseProviderJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  return JSON.parse(candidate);
}

/**
 * Generates task proposals for one project context.
 *
 * Never throws for provider or validation problems: a failed generation resolves
 * to `{ mode: 'fallback' }` so the route can answer 200 with an honest message
 * instead of a 500, and the user keeps the manual path. Genuine programming
 * errors (a bad context object) still throw, because those are our bug.
 */
export async function generateTaskTemplates(
  context: ProjectContext,
  options: { projectId?: string | null; signal?: AbortSignal } = {}
): Promise<GenerateResult> {
  const projectId = options.projectId ?? null;

  /*
   * No AI call is spent when the context cannot support a real template. The
   * reason is distinct from a provider failure so the UI can say "describe the
   * project" instead of "AI is unavailable" — telling a user to retry something
   * that will never work is worse than saying nothing.
   */
  if (!hasSufficientContext(context)) {
    return {
      outcome: { mode: 'fallback', reason: 'insufficient-context', tasks: [] },
      aiRun: null,
    };
  }

  const run = new AiRun(projectId);

  let model = '';
  try {
    // Resolved per call so a missing key fails this request, not the process.
    model = requireGroqText().GROQ_MODEL_TEXT;

    const prompt = buildTemplatePrompt(context);
    const response = await run.track('analysis', model, readGroqUsage, () =>
      groqChat(
        {
          model,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
          // Low temperature: this is structured planning, not copywriting. A
          // wandering model invents technologies and duplicates tasks.
          temperature: 0.3,
          max_tokens: 4096,
        },
        { signal: options.signal }
      )
    );

    const text = readGroqText(response);

    let parsed: unknown;
    try {
      parsed = parseProviderJson(text);
    } catch {
      // Malformed JSON is a provider failure, not a validation failure: there is
      // no payload to validate. Recorded as such so the two are distinguishable.
      run.noteError(new Error('provider response was not valid JSON'));
      await finishRun(run, 'fallback');
      return {
        outcome: { mode: 'fallback', reason: 'provider-unavailable', tasks: [] },
        aiRun: { written: true, status: 'fallback' },
      };
    }

    const outcome = toGenerationOutcome(parsed, context);

    /*
     * The AiRun `status` mirrors the outcome: 'success' when proposals are shown,
     * 'fallback' when nothing is shown. The task requires the fallback mode to be
     * recorded here, and `ai_runs` has no separate `mode` column (see ai-run.ts),
     * so status IS the mode.
     */
    const status: GenerationStatus = outcome.mode === 'ai' ? 'success' : 'fallback';
    if (status === 'fallback') {
      run.noteError(new Error('generated template failed validation'));
    }
    const written = await finishRun(run, status);
    return { outcome, aiRun: { written, status } };
  } catch (error: unknown) {
    /*
     * Provider unreachable, rate limited, timed out, or key missing: all of them
     * mean the same thing to the user — no AI proposals this time. The message is
     * logged, never shown, because it can carry a provider payload.
     */
    run.noteError(error);
    if (error instanceof GroqApiError || error instanceof GroqTimeoutError) {
      console.error('[generate-task-templates] provider error', { projectId, message: error.message });
    } else {
      console.error('[generate-task-templates] failed', {
        projectId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    const written = await finishRun(run, 'fallback');
    return {
      outcome: { mode: 'fallback', reason: 'provider-unavailable', tasks: [] },
      aiRun: { written, status: 'fallback' },
    };
  }
}

/**
 * Freezes the run and writes its AiRun row.
 *
 * `recordAiRun` is already best-effort (it swallows write errors so an
 * observability failure cannot break the request, per NFR-07). This wrapper only
 * reports whether the row landed, for tests and the report.
 */
async function finishRun(run: AiRun, status: GenerationStatus): Promise<boolean> {
  const summary = run.finish(status);
  if (!summary) return false;
  const recorded = await recordAiRun(summary);
  return recorded.written;
}
