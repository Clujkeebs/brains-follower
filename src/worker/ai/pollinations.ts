// Pollinations provider (free, no key, text only, strict per-IP limit: about one reply per 45 s).

import type { AiReview } from '../../lib/types';
import type { Env } from '../env';
import { getJsonMeta, setMeta } from '../db';
import { buildAiPrompt, computeQuantChecks } from './prompt';
import { extractErrorMessage, openAiContentText, parseAiReview, unavailableReview, type AiParsed, type AiPostInput, type AiReviewMeta } from './parse';

const POLLINATIONS_URL = 'https://text.pollinations.ai/openai';
const POLLINATIONS_GAP_MS = 46_000;
const POLLINATIONS_REGION_META = 'ai_poll_region';
const POLLINATIONS_REGION_ERROR =
  "Keyless free AI (Pollinations) is not available from this server's region. Kilo (free, no key) was tried first; add a free KILO_API_KEY or GEMINI_API_KEY in Sites → Secrets, then deploy again.";

/** Wait before the single retry on a transient Pollinations 5xx, or null when no retry should happen. */
export function pollinationsRetryMs(status: number, retryAfterHeader: string | null): number | null {
  if (status < 500 || status > 599) return null;
  const retryAfter = Number(retryAfterHeader);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(12_000, Math.max(2_000, Math.round(retryAfter * 1000)));
  return 10_000;
}

/** Pollinations answers 503 "The Classic API is at its limit right now" when it refuses a Cloudflare region; retrying does not help. */
export function isPollinationsRegionBlock(status: number, body: string): boolean {
  return status === 503 && /classic api is at its limit/i.test(body);
}

type PollinationsCall = { ok: true; text: string; regionFlag: boolean } | { ok: false; error: string };

/** One chat request with the shared cooldown, backoff and region handling. */
async function callPollinations(env: Env, model: string, prompt: string): Promise<PollinationsCall> {
  const now = Date.now();
  const backoff = await getJsonMeta<{ until: number }>(env, 'ai_poll_backoff');
  if (backoff && backoff.until > now) {
    return { ok: false, error: `Free AI is cooling down after a rate limit (${Math.ceil((backoff.until - now) / 1000)}s)` };
  }
  const last = await getJsonMeta<{ at: number }>(env, 'ai_poll_last');
  if (last && now - last.at < POLLINATIONS_GAP_MS) {
    const wait = Math.ceil((POLLINATIONS_GAP_MS - (now - last.at)) / 1000);
    return { ok: false, error: `Free AI cooldown, try again in ${wait}s` };
  }
  const regionFlag = await getJsonMeta<{ at: number }>(env, POLLINATIONS_REGION_META);
  await setMeta(env, 'ai_poll_last', JSON.stringify({ at: now }));
  const payload = JSON.stringify({
    model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0,
  });
  let res: Response | null = null;
  let body = '';
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await fetch(POLLINATIONS_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(45_000),
      });
      body = await res.text();
      if (res.ok) break;
      if (res.status === 402 || res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(15 * 60_000, retryAfter * 1000) : 60_000;
        await setMeta(env, 'ai_poll_backoff', JSON.stringify({ until: Date.now() + waitMs }));
        return { ok: false, error: `Free AI rate limit reached. Next try in ${Math.ceil(waitMs / 1000)}s` };
      }
      if (isPollinationsRegionBlock(res.status, body)) {
        await setMeta(env, POLLINATIONS_REGION_META, JSON.stringify({ at: Date.now() }));
        return { ok: false, error: POLLINATIONS_REGION_ERROR };
      }
      const retryMs = pollinationsRetryMs(res.status, res.headers.get('retry-after'));
      if (retryMs === null || attempt === 1) break;
      // Transient 5xx (for example "Classic API is at its limit right now"): wait once and retry.
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  } catch (e) {
    return { ok: false, error: `Free AI request failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!res || !res.ok) {
    return { ok: false, error: `Free AI error HTTP ${res ? res.status : 0}: ${extractErrorMessage(body).slice(0, 160)}` };
  }
  let json: { choices?: Array<{ message?: { content?: unknown } }> };
  try {
    json = JSON.parse(body) as typeof json;
  } catch {
    return { ok: false, error: 'Free AI returned non-JSON' };
  }
  const text = openAiContentText(json.choices?.[0]?.message?.content);
  if (!text.trim()) return { ok: false, error: 'Free AI returned an empty reply' };
  return { ok: true, text, regionFlag: !!regionFlag };
}

export async function reviewWithPollinations(
  env: Env,
  model: string,
  parsed: AiParsed,
  input: AiPostInput,
  images: string[],
  marketPrice: number | null,
  at: string,
): Promise<AiReview> {
  const meta: AiReviewMeta = { provider: 'pollinations', model, imageCount: images.length, imagesRead: 0, at };
  const prompt = buildAiPrompt({
    text: input.text,
    parsed,
    imageCount: images.length,
    imagesAvailable: 0,
    canSeeImages: false,
    checks: computeQuantChecks(parsed, marketPrice),
  });
  const r = await callPollinations(env, model, prompt);
  if (!r.ok) return unavailableReview(meta, r.error);
  const review = parseAiReview(r.text, meta);
  if (review.verdict !== 'unavailable' && r.regionFlag) await setMeta(env, POLLINATIONS_REGION_META, '');
  return review;
}

/** Plain text completion for the AI fill rescue (same cooldown, backoff and region rules). */
export async function completeWithPollinations(env: Env, model: string, prompt: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const r = await callPollinations(env, model, prompt);
  if (!r.ok) return { ok: false, error: r.error };
  if (r.regionFlag) await setMeta(env, POLLINATIONS_REGION_META, '');
  return { ok: true, text: r.text };
}
