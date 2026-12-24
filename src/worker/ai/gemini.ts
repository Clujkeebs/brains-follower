// Gemini provider (free Google AI Studio key, reads text and images).

import type { AiReview } from '../../lib/types';
import type { Env } from '../env';
import { buildAiPrompt, computeQuantChecks } from './prompt';
import { loadInlineImages, parseAiReview, unavailableReview, type AiParsed, type AiPostInput, type AiReviewMeta } from './parse';
import { readEnv } from './models';

const GEMINI_FALLBACK_MODEL = 'gemini-flash-latest';

type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  promptFeedback?: { blockReason?: string };
  error?: { message?: string };
}

type GeminiCall = { ok: true; text: string } | { ok: false; error: string; status: number };

async function callGemini(env: Env, model: string, parts: GeminiPart[]): Promise<GeminiCall> {
  const key = readEnv(env, 'GEMINI_API_KEY');
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
          generationConfig: { temperature: 0, maxOutputTokens: 700 },
        }),
        signal: AbortSignal.timeout(25_000),
      },
    );
    const body = await res.text();
    let json: GeminiResponse = {};
    try {
      json = JSON.parse(body) as GeminiResponse;
    } catch {
      if (!res.ok) return { ok: false, error: `Gemini returned HTTP ${res.status}`, status: res.status };
      return { ok: false, error: 'Gemini returned non-JSON', status: res.status };
    }
    if (!res.ok) {
      const detail = json.error?.message ? `: ${json.error.message.slice(0, 180)}` : '';
      return { ok: false, error: `Gemini API error HTTP ${res.status}${detail}`, status: res.status };
    }
    if (json.promptFeedback?.blockReason) {
      return { ok: false, error: `Gemini blocked the request (${json.promptFeedback.blockReason})`, status: 200 };
    }
    const partsOut = json.candidates?.[0]?.content?.parts ?? [];
    const text = partsOut
      .filter((p) => typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
      .trim();
    if (!text) return { ok: false, error: 'Gemini returned an empty reply', status: 200 };
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: `Gemini request failed: ${e instanceof Error ? e.message : String(e)}`, status: 0 };
  }
}

export async function reviewWithGemini(
  env: Env,
  model: string,
  parsed: AiParsed,
  input: AiPostInput,
  images: string[],
  marketPrice: number | null,
  at: string,
): Promise<AiReview> {
  const inline = await loadInlineImages(images);
  const prompt = buildAiPrompt({
    text: input.text,
    parsed,
    imageCount: images.length,
    imagesAvailable: inline.length,
    canSeeImages: true,
    checks: computeQuantChecks(parsed, marketPrice),
  });
  const parts: GeminiPart[] = [{ text: prompt }, ...inline.map((img) => ({ inlineData: { mimeType: img.mime, data: img.data } }))];
  let usedModel = model;
  let r = await callGemini(env, usedModel, parts);
  if (!r.ok && r.status === 404 && usedModel !== GEMINI_FALLBACK_MODEL) {
    usedModel = GEMINI_FALLBACK_MODEL;
    r = await callGemini(env, usedModel, parts);
  }
  const meta: AiReviewMeta = { provider: 'gemini', model: usedModel, imageCount: images.length, imagesRead: inline.length, at };
  if (!r.ok) return unavailableReview(meta, r.error);
  return parseAiReview(r.text, meta);
}

/** Plain text completion for the AI fill rescue (same 404 fallback model). */
export async function completeWithGemini(env: Env, model: string, prompt: string): Promise<{ ok: true; text: string; model: string } | { ok: false; error: string }> {
  let usedModel = model;
  let r = await callGemini(env, usedModel, [{ text: prompt }]);
  if (!r.ok && r.status === 404 && usedModel !== GEMINI_FALLBACK_MODEL) {
    usedModel = GEMINI_FALLBACK_MODEL;
    r = await callGemini(env, usedModel, [{ text: prompt }]);
  }
  return r.ok ? { ok: true, text: r.text, model: usedModel } : { ok: false, error: r.error };
}
