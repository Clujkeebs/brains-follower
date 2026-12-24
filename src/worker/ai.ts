// AI models: research review, the trade call (AI executes every entry), and the fill rescue.
// The AI never changes parsed prices, size, stops or targets; the desk applies its call.
//
// The models come from the list in src/config/models.ts (one line per model, in priority order).
// Add a better model there; when its key env var is missing it is skipped cleanly and the next
// model is tried. Supported providers: gemini, kilo, pollinations, openai-compatible.
//
// This file is the entry point. The provider code lives in src/worker/ai/:
//   prompt.ts       research review prompt text + deterministic pre-checks
//   parse.ts        review parsing, inline image loading, shared reply helpers
//   exec.ts         trade call prompts (lock in + re-check) + reply parser
//   fill.ts         AI fill rescue prompts (lock in + re-check) + reply parser
//   models.ts       model list helpers + getAiStatus (what is active / waiting for a key / cooling down)
//   gemini.ts       Google Gemini (text + images)
//   kilo.ts         Kilo AI Gateway free models (vision + text, rate-limit and region handling)
//   pollinations.ts keyless text fallback
//   openai.ts       generic OpenAI-compatible endpoint

import type { AiProvider, AiReview, SignalRow } from '../lib/types';
import type { Env } from './env';
import { AI_MODELS, type AiModelConfig } from '../config/models';
import { makePriceContext } from './prices';
import { isAllowedTelegramImageUrl } from './telegram';
import { modelIdFor, modelUsable, kiloModel } from './ai/models';
import { parsedFromSignal, unavailableReview, type AiParsed, type AiPostInput, type AiReviewMeta } from './ai/parse';
import { completeWithGemini, reviewWithGemini } from './ai/gemini';
import { completeWithKilo, reviewWithKilo } from './ai/kilo';
import { completeWithPollinations, reviewWithPollinations } from './ai/pollinations';
import { completeWithOpenAiCompatible, reviewWithOpenAiCompatible } from './ai/openai';

// Model ids and defaults.
export { DEFAULT_GEMINI_MODEL, DEFAULT_KILO_MODEL, DEFAULT_KILO_VISION_MODEL, AI_MODELS } from '../config/models';
export type { AiModelConfig, ModelProvider } from '../config/models';

// Prompt and deterministic checks.
export { buildAiPrompt, computeQuantChecks } from './ai/prompt';
export type { AiPromptInput, QuantChecks } from './ai/prompt';

// Review parsing and shared helpers.
export { kiloErrorDetail, parseAiReview, unavailableReview } from './ai/parse';
export type { AiPostInput, AiReviewMeta } from './ai/parse';

// AI fill rescue prompt and parser (used only when an entry order does not fill).
export { buildFillPrompt, buildFillRecheckPrompt, parseFillDecision, LIVE_FILL_ACTIONS, PENDING_FILL_ACTIONS } from './ai/fill';
export type { FillAction, FillContext, FillDecision, FillTrigger } from './ai/fill';

// Trade call (AI executes the entry: lock in, then re-check with fresh market facts).
export { buildExecPrompt, buildRecheckPrompt, parseTradeCall } from './ai/exec';
export type { ExecBrief, ExecMarket, ExecReview, TradeCall, TradeCallDecision } from './ai/exec';

// Provider status and helpers.
export { getAiStatus, isGeminiConfigured, kiloModel, kiloVisionModel, modelIdFor, modelKey, modelUsable } from './ai/models';
export type { KeylessAiProblem, KeylessAiProblems } from './ai/models';
export { isKiloRegionBlock, kiloBackoffMs } from './ai/kilo';
export { isPollinationsRegionBlock, pollinationsRetryMs } from './ai/pollinations';

/** Best-effort public price for the signal pair, used only as reference context in the prompt. */
async function referencePrice(env: Env, pair: string | null): Promise<number | null> {
  if (!pair) return null;
  try {
    const ctx = makePriceContext(env);
    const ref = await ctx.resolve(pair);
    if (!ref) return null;
    const price = await ctx.price(ref);
    return price !== null && Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

async function reviewWithModel(
  env: Env,
  spec: AiModelConfig,
  model: string,
  parsed: AiParsed,
  input: AiPostInput,
  images: string[],
  marketPrice: number | null,
  at: string,
): Promise<AiReview> {
  switch (spec.provider) {
    case 'gemini':
      return reviewWithGemini(env, model, parsed, input, images, marketPrice, at);
    case 'kilo':
      return reviewWithKilo(env, spec, model, parsed, input, images, marketPrice, at);
    case 'pollinations':
      return reviewWithPollinations(env, model, parsed, input, images, marketPrice, at);
    case 'openai-compatible':
      return reviewWithOpenAiCompatible(env, spec, model, parsed, input, images, marketPrice, at);
    default:
      return unavailableReview(
        { provider: spec.provider, model, imageCount: images.length, imagesRead: 0, at },
        `Unknown provider "${String((spec as { provider?: unknown }).provider)}" for ${spec.name}`,
      );
  }
}

/**
 * Review one signal post with the configured model list. Never throws.
 * Models are tried in list order: switched-off or key-missing models are skipped; vision-only models
 * only run on posts with images; the first valid take/skip answer wins. If every model fails, the
 * review is "unavailable" and the error lists each model's reason.
 */
export async function reviewSignalPost(env: Env, sig: SignalRow, post: AiPostInput): Promise<AiReview> {
  const at = new Date().toISOString();
  const images = (post.images ?? []).filter(isAllowedTelegramImageUrl);
  const input: AiPostInput = { text: post.text ?? '', images };
  const parsed = parsedFromSignal(sig);
  const marketPrice = await referencePrice(env, sig.pair);

  const errors: string[] = [];
  let firstMeta: AiReviewMeta | null = null;

  for (const spec of AI_MODELS) {
    if (!modelUsable(env, spec)) continue;
    const model = modelIdFor(env, spec);
    if (!model) continue;
    if (spec.visionOnly && images.length === 0) continue;
    const review = await reviewWithModel(env, spec, model, parsed, input, images, marketPrice, at);
    if (review.verdict !== 'unavailable') return review;
    errors.push(`${spec.name}: ${review.error || 'failed'}`);
    if (!firstMeta) {
      firstMeta = {
        provider: spec.provider,
        model: review.model ?? model,
        imageCount: images.length,
        imagesRead: review.images_read,
        at,
      };
    }
  }

  const meta = firstMeta ?? {
    provider: 'kilo' as const,
    model: kiloModel(env),
    imageCount: images.length,
    imagesRead: 0,
    at,
  };
  const error =
    errors.length > 0
      ? errors.join(' | ').slice(0, 420)
      : 'No AI model is configured. Add a key (for example GEMINI_API_KEY or OPENAI_API_KEY) or keep a free model in the list.';
  return unavailableReview(meta, error);
}

export interface AiTextResult {
  ok: boolean;
  text: string;
  provider: AiProvider;
  model: string | null;
  error: string;
}

/**
 * Plain text completion with the same model list as the reviewer (no images).
 * Used by the AI trade call (lock in + re-check) and by the AI fill rescue. Never throws.
 */
export async function completeWithAi(env: Env, prompt: string): Promise<AiTextResult> {
  const errors: string[] = [];
  let first: { provider: AiProvider; model: string | null } | null = null;
  for (const spec of AI_MODELS) {
    if (!modelUsable(env, spec)) continue;
    if (spec.visionOnly) continue;
    const model = modelIdFor(env, spec);
    if (!model) continue;
    if (!first) first = { provider: spec.provider, model };
    let res: { ok: true; text: string; model?: string } | { ok: false; error: string };
    switch (spec.provider) {
      case 'gemini':
        res = await completeWithGemini(env, model, prompt);
        break;
      case 'kilo':
        res = await completeWithKilo(env, model, prompt);
        break;
      case 'pollinations':
        res = await completeWithPollinations(env, model, prompt);
        break;
      case 'openai-compatible':
        res = await completeWithOpenAiCompatible(env, spec, model, prompt);
        break;
      default:
        res = { ok: false, error: `Unknown provider "${String((spec as { provider?: unknown }).provider)}" for ${spec.name}` };
    }
    if (res.ok) return { ok: true, text: res.text, provider: spec.provider, model: res.model ?? model, error: '' };
    errors.push(`${spec.name}: ${res.error}`);
  }
  const error =
    errors.length > 0
      ? errors.join(' | ').slice(0, 420)
      : 'No AI model is configured. Add a key (for example GEMINI_API_KEY or OPENAI_API_KEY) or keep a free model in the list.';
  return { ok: false, text: '', provider: first?.provider ?? 'kilo', model: first?.model ?? null, error };
}
