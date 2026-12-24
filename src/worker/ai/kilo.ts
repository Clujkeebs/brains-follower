// Kilo AI Gateway provider (free models, no key needed; optional KILO_API_KEY).
// Free reasoning models would otherwise spend the whole budget on hidden reasoning and return no content,
// so every call turns reasoning off. Gateway rate limits and region blocks are remembered in D1 meta.

import type { AiReview } from '../../lib/types';
import type { Env } from '../env';
import { getJsonMeta, setMeta } from '../db';
import { buildAiPrompt, computeQuantChecks } from './prompt';
import {
  kiloErrorDetail,
  loadInlineImages,
  openAiContentText,
  parseAiReview,
  unavailableReview,
  type AiParsed,
  type AiPostInput,
  type AiReviewMeta,
  type InlineImage,
} from './parse';
import { readEnv } from './models';

const KILO_URL = 'https://ai-gateway.kilo.ai/api/v1/chat/completions';
const KILO_BACKOFF_META = 'ai_kilo_backoff';
const KILO_REGION_META = 'ai_kilo_region';
const KILO_BACKOFF_DEFAULT_MS = 5 * 60_000;
const KILO_BACKOFF_MAX_MS = 60 * 60_000;
const REGION_FLAG_TTL_MS = 6 * 60 * 60 * 1000;

/** True for an explicit country/region refusal from the Kilo gateway (or the Cloudflare layer in front of it). */
export function isKiloRegionBlock(status: number, body: string): boolean {
  if (status === 451) return true;
  return status === 403 && /(region|country|territor|geo-?block|not available in your|unsupported_country)/i.test(body);
}

/** Backoff after a Kilo gateway rate limit: Retry-After when given (30 s to 60 min), else 5 minutes. */
export function kiloBackoffMs(retryAfterHeader: string | null): number {
  const retryAfter = Number(retryAfterHeader);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(KILO_BACKOFF_MAX_MS, Math.max(30_000, Math.round(retryAfter * 1000)));
  }
  return KILO_BACKOFF_DEFAULT_MS;
}

interface KiloCallSuccess {
  ok: true;
  text: string;
}

interface KiloCallFailure {
  ok: false;
  error: string;
  status: number;
  /** Gateway rate limit (not an upstream provider error). */
  rateLimited: boolean;
  region: boolean;
  retryAfter: string | null;
}

type KiloCall = KiloCallSuccess | KiloCallFailure;

async function callKilo(env: Env, model: string, prompt: string, inline: InlineImage[], timeoutMs: number): Promise<KiloCall> {
  const key = readEnv(env, 'KILO_API_KEY');
  const content =
    inline.length > 0
      ? [{ type: 'text', text: prompt }, ...inline.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } }))]
      : prompt;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  try {
    const res = await fetch(KILO_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content }],
        temperature: 0,
        max_tokens: 700,
        reasoning: { enabled: false },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text();
    const fail = (status: number, error: string, opts: { rateLimited?: boolean; region?: boolean } = {}): KiloCallFailure => ({
      ok: false,
      error,
      status,
      rateLimited: !!opts.rateLimited,
      region: !!opts.region,
      retryAfter: res.headers.get('retry-after'),
    });
    let json: { choices?: Array<{ message?: { content?: unknown; reasoning?: unknown } }>; error?: { code?: number } | string } = {};
    try {
      json = JSON.parse(body) as typeof json;
    } catch {
      if (!res.ok) return fail(res.status, `Kilo API error HTTP ${res.status}: ${kiloErrorDetail(body)}`);
      return fail(res.status, 'Kilo returned non-JSON');
    }
    if (!res.ok) {
      const detail = kiloErrorDetail(body);
      const code = res.status || (typeof json.error === 'object' && json.error?.code ? Number(json.error.code) : 0);
      const region = isKiloRegionBlock(res.status, body);
      // Upstream provider failures come back as 503/429 with provider metadata; only the gateway's own 429 is an IP/account limit.
      const upstream = /"provider_name"\s*:/.test(body) || /upstream/i.test(detail);
      const rateLimited = code === 429 && !upstream;
      const label = region ? 'Kilo region error' : rateLimited ? 'Kilo rate limit' : 'Kilo API error';
      return fail(code, `${label} HTTP ${code}: ${detail}`, { rateLimited, region });
    }
    const msg = json.choices?.[0]?.message;
    const text = openAiContentText(msg?.content);
    if (!text.trim()) {
      const hadReasoning = typeof msg?.reasoning === 'string' && msg.reasoning.trim().length > 0;
      return fail(res.status, hadReasoning ? 'Kilo returned only reasoning and no answer' : 'Kilo returned an empty reply');
    }
    return { ok: true, text };
  } catch (e) {
    return {
      ok: false,
      error: `Kilo request failed: ${e instanceof Error ? e.message : String(e)}`,
      status: 0,
      rateLimited: false,
      region: false,
      retryAfter: null,
    };
  }
}

async function recordKiloFailure(env: Env, r: KiloCallFailure): Promise<void> {
  if (r.region) {
    await setMeta(env, KILO_REGION_META, JSON.stringify({ at: Date.now() }));
    return;
  }
  if (r.rateLimited) {
    await setMeta(env, KILO_BACKOFF_META, JSON.stringify({ until: Date.now() + kiloBackoffMs(r.retryAfter) }));
    return;
  }
  if (r.status >= 500 && r.status <= 599) {
    // Short pause so /api/state reports the fallback provider while Kilo's upstream is down.
    await setMeta(env, KILO_BACKOFF_META, JSON.stringify({ until: Date.now() + 60_000 }));
  }
}

/** Clear failure flags after a good answer. No writes when there is nothing to clear. */
async function clearKiloFlags(env: Env): Promise<void> {
  if (await getJsonMeta<{ until: number }>(env, KILO_BACKOFF_META)) await setMeta(env, KILO_BACKOFF_META, '');
  if (await getJsonMeta<{ at: number }>(env, KILO_REGION_META)) await setMeta(env, KILO_REGION_META, '');
}

/** Why Kilo cannot be called right now (region block or rate-limit cooldown), or null when it can. */
async function kiloBlockedReason(env: Env, now = Date.now()): Promise<string | null> {
  const region = await getJsonMeta<{ at: number }>(env, KILO_REGION_META);
  if (region && typeof region.at === 'number' && now - region.at < REGION_FLAG_TTL_MS) {
    return 'Kilo free AI is refused from this server region (it will be retried later)';
  }
  const backoff = await getJsonMeta<{ until: number }>(env, KILO_BACKOFF_META);
  if (backoff && backoff.until > now) {
    return `Kilo free AI is cooling down after a rate limit (${Math.ceil((backoff.until - now) / 1000)}s)`;
  }
  return null;
}

/**
 * Review with one Kilo model entry.
 * Vision entries (spec.vision) read attached images; text entries judge from the text and are told
 * when images exist but could not be read. A gateway rate limit / region block stops all Kilo calls.
 */
export async function reviewWithKilo(
  env: Env,
  spec: { vision?: boolean },
  model: string,
  parsed: AiParsed,
  input: AiPostInput,
  images: string[],
  marketPrice: number | null,
  at: string,
): Promise<AiReview> {
  const meta = (m: string, imagesRead: number): AiReviewMeta => ({ provider: 'kilo', model: m, imageCount: images.length, imagesRead, at });
  const blocked = await kiloBlockedReason(env);
  if (blocked) return unavailableReview(meta(model, 0), blocked);

  const checks = computeQuantChecks(parsed, marketPrice);

  if (spec.vision && images.length > 0) {
    const inline = await loadInlineImages(images);
    if (inline.length === 0) return unavailableReview(meta(model, 0), 'Attached images could not be loaded');
    const prompt = buildAiPrompt({
      text: input.text,
      parsed,
      imageCount: images.length,
      imagesAvailable: inline.length,
      canSeeImages: true,
      checks,
    });
    const vr = await callKilo(env, model, prompt, inline, 30_000);
    if (vr.ok) {
      const review = parseAiReview(vr.text, meta(model, inline.length));
      if (review.verdict !== 'unavailable') await clearKiloFlags(env);
      return review;
    }
    await recordKiloFailure(env, vr);
    return unavailableReview(meta(model, inline.length), vr.error);
  }

  const prompt = buildAiPrompt({
    text: input.text,
    parsed,
    imageCount: images.length,
    imagesAvailable: 0,
    canSeeImages: false,
    checks,
  });
  let r = await callKilo(env, model, prompt, [], 45_000);
  if (!r.ok && r.status >= 500 && !r.region && !r.rateLimited) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    r = await callKilo(env, model, prompt, [], 45_000);
  }
  if (!r.ok) {
    await recordKiloFailure(env, r);
    return unavailableReview(meta(model, 0), r.error);
  }
  const review = parseAiReview(r.text, meta(model, 0));
  if (review.verdict !== 'unavailable') await clearKiloFlags(env);
  return review;
}

/** Plain text completion for the AI fill rescue (same backoff and region rules as the reviewer). */
export async function completeWithKilo(env: Env, model: string, prompt: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const blocked = await kiloBlockedReason(env);
  if (blocked) return { ok: false, error: blocked };
  let r = await callKilo(env, model, prompt, [], 30_000);
  if (!r.ok && r.status >= 500 && !r.region && !r.rateLimited) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    r = await callKilo(env, model, prompt, [], 30_000);
  }
  if (!r.ok) {
    await recordKiloFailure(env, r);
    return { ok: false, error: r.error };
  }
  await clearKiloFlags(env);
  return { ok: true, text: r.text };
}
