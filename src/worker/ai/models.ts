// Model list helpers: which models are usable right now, and the status shown in the dashboard.
// The list itself lives in src/config/models.ts (one line per model).

import type { AiModelStatus, AiStatus } from '../../lib/types';
import type { Env } from '../env';
import { AI_MODELS, DEFAULT_KILO_MODEL, DEFAULT_KILO_VISION_MODEL, type AiModelConfig } from '../../config/models';

export type KeylessAiProblem = 'region' | 'rate_limited';

/** Why a keyless provider cannot be used right now (from the stored failure flags in core.ts). */
export interface KeylessAiProblems {
  kilo?: KeylessAiProblem | null;
  pollinations?: KeylessAiProblem | null;
}

const OFF_WORDS = /^(off|none|false|0)$/i;

/** Read any env var by name as a trimmed string (lets a model line use any key env name). */
export function readEnv(env: Env, name: string): string {
  const v = (env as unknown as Record<string, unknown>)[name];
  return typeof v === 'string' ? v.trim() : '';
}

export function isGeminiConfigured(env: Env): boolean {
  return readEnv(env, 'GEMINI_API_KEY').length > 0;
}

/** Text model id for Kilo (kept for backward compatibility; the list entry uses KILO_MODEL too). */
export function kiloModel(env: Env): string {
  return readEnv(env, 'KILO_MODEL') || DEFAULT_KILO_MODEL;
}

/** Vision model id for Kilo. KILO_VISION_MODEL=off/none/false/0 disables it. */
export function kiloVisionModel(env: Env): string {
  const raw = (env.KILO_VISION_MODEL ?? DEFAULT_KILO_VISION_MODEL).trim();
  return OFF_WORDS.test(raw) ? '' : raw;
}

/** Model id for one list entry, after the optional modelEnv override. '' means the model is switched off. */
export function modelIdFor(env: Env, spec: AiModelConfig): string {
  if (!spec.modelEnv) return spec.model;
  const bag = env as unknown as Record<string, unknown>;
  const raw = typeof bag[spec.modelEnv] === 'string' ? (bag[spec.modelEnv] as string).trim() : '';
  if (!raw) return spec.model;
  return OFF_WORDS.test(raw) ? '' : raw;
}

/** API key for one list entry from its keyEnv name ('' when unset or when the model needs no key). */
export function modelKey(env: Env, spec: AiModelConfig): string {
  return spec.keyEnv ? readEnv(env, spec.keyEnv) : '';
}

/** true/false when the model has a keyEnv; null when it needs no key at all. */
export function modelKeySet(env: Env, spec: AiModelConfig): boolean | null {
  return spec.keyEnv ? modelKey(env, spec).length > 0 : null;
}

/** A model is usable when it is switched on, has a model id, and its required key (if any) is set. */
export function modelUsable(env: Env, spec: AiModelConfig): boolean {
  if (spec.enabled === false) return false;
  if (!modelIdFor(env, spec)) return false;
  if (spec.keyEnv && !spec.keyOptional && !modelKey(env, spec)) return false;
  return true;
}

function providerProblem(spec: AiModelConfig, problems: KeylessAiProblems): KeylessAiProblem | null {
  if (spec.provider === 'kilo') return problems.kilo ?? null;
  if (spec.provider === 'pollinations') return problems.pollinations ?? null;
  return null;
}

interface ActiveModel {
  spec: AiModelConfig;
  model: string;
}

/** First usable model for normal text review (vision-only entries never lead). */
function pickActiveModel(env: Env, problems: KeylessAiProblems): ActiveModel | null {
  for (const spec of AI_MODELS) {
    if (!modelUsable(env, spec)) continue;
    if (spec.visionOnly) continue;
    if (providerProblem(spec, problems)) continue;
    const model = modelIdFor(env, spec);
    if (model) return { spec, model };
  }
  return null;
}

function kiloNote(env: Env): string {
  const visionModel = kiloVisionModel(env);
  return (
    'Kilo AI Gateway free models, no key needed (anonymous, about 200 requests per hour per server IP). ' +
    (visionModel
      ? 'Attached images are also tried with a free vision model; when that model does not answer, the reviewer judges from the text only. '
      : 'Text only; set KILO_VISION_MODEL to use a free vision model for images. ') +
    'Falls back to Pollinations when Kilo is busy. Optional: add a free KILO_API_KEY (app.kilo.ai/profile) for higher limits, or GEMINI_API_KEY for reliable image reading.'
  );
}

function baseStatus(env: Env, problems: KeylessAiProblems, active: ActiveModel | null): Omit<AiStatus, 'models'> {
  const kNote = kiloNote(env);
  if (active && active.spec.provider === 'gemini') {
    return {
      provider: 'gemini',
      model: active.model,
      vision: true,
      ready: true,
      note: 'Google Gemini free tier (GEMINI_API_KEY is set). Reads the signal text and attached images.',
    };
  }
  if (active && active.spec.provider === 'kilo') {
    return { provider: 'kilo', model: kiloModel(env), vision: false, ready: true, note: kNote };
  }
  if (active && active.spec.provider === 'pollinations') {
    if (!problems.kilo) {
      return {
        provider: 'pollinations',
        model: active.model,
        vision: false,
        ready: true,
        note: `Using the keyless Pollinations fallback (text only, about one reply per 45 seconds). ${kNote}`,
      };
    }
    const kiloDown = problems.kilo === 'region' ? 'Kilo is refused from this server region' : 'Kilo is cooling down after a rate limit';
    return {
      provider: 'pollinations',
      model: active.model,
      vision: false,
      ready: true,
      note: `${kiloDown}; using the keyless Pollinations fallback for now (text only, about one reply per 45 seconds). ${kNote}`,
    };
  }
  if (active) {
    return {
      provider: active.spec.provider,
      model: active.model,
      vision: !!active.spec.vision,
      ready: true,
      note: `${active.spec.name} is used now (${active.spec.keyEnv ?? 'no key needed'}).`,
    };
  }
  const kiloDown = problems.kilo
    ? problems.kilo === 'region'
      ? 'Kilo is refused from this server region'
      : 'Kilo is cooling down after a rate limit'
    : 'Kilo is not available';
  const pollDown = problems.pollinations
    ? problems.pollinations === 'region'
      ? 'Pollinations is refused from this server region'
      : 'Pollinations is cooling down after a rate limit'
    : 'no other model is configured';
  return {
    provider: 'kilo',
    model: kiloModel(env),
    vision: false,
    ready: false,
    note: `No free AI reviewer is available right now (${kiloDown}; ${pollDown}). Wait for the limit to reset, or add a free KILO_API_KEY (app.kilo.ai/profile) or GEMINI_API_KEY (Google AI Studio, aistudio.google.com/app/apikey) in Sites → Secrets, then deploy again. Automatic entries need an AI call: no model means no trade. Manual Approve still works.`,
  };
}

function statusOf(env: Env, spec: AiModelConfig, problems: KeylessAiProblems, active: ActiveModel | null): AiModelStatus {
  const model = modelIdFor(env, spec);
  const keySet = modelKeySet(env, spec);
  const problem = providerProblem(spec, problems);
  let status: AiModelStatus['status'];
  let note: string;
  if (spec.enabled === false) {
    status = 'disabled';
    note = 'Off (disabled in the model list)';
  } else if (!model) {
    status = 'disabled';
    note = 'Off (model id is empty or set to off)';
  } else if (spec.keyEnv && !spec.keyOptional && !keySet) {
    status = 'needs_key';
    note = `Needs ${spec.keyEnv}`;
  } else if (problem) {
    status = 'cooldown';
    note = problem === 'region' ? 'Region blocked; cooling down' : 'Rate limited; cooling down';
  } else {
    status = 'ready';
    note = spec.keyOptional && !keySet ? 'Free; no key needed' : spec.keyEnv ? `Ready (${spec.keyEnv} is set)` : 'Ready; no key needed';
  }
  if (active && active.spec === spec && status === 'ready') {
    status = 'active';
    note = 'Used now';
  }
  return {
    name: spec.name,
    provider: spec.provider,
    model,
    keyEnv: spec.keyEnv ?? null,
    keySet,
    vision: !!spec.vision,
    status,
    note,
  };
}

/** Status of the AI reviewer: the active model, a plain note, and every model from the list. */
export function getAiStatus(env: Env, problems: KeylessAiProblems = {}): AiStatus {
  const active = pickActiveModel(env, problems);
  const base = baseStatus(env, problems, active);
  const models = AI_MODELS.map((spec) => statusOf(env, spec, problems, active));
  return { ...base, models };
}
