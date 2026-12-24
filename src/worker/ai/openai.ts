// Generic OpenAI-compatible provider: works with any /chat/completions API (OpenAI, OpenRouter, Groq, ...).
// Add one line to src/config/models.ts with provider 'openai-compatible' and a baseUrl to use it.

import type { AiReview } from '../../lib/types';
import type { AiModelConfig } from '../../config/models';
import type { Env } from '../env';
import { buildAiPrompt, computeQuantChecks } from './prompt';
import {
  extractErrorMessage,
  loadInlineImages,
  openAiContentText,
  parseAiReview,
  unavailableReview,
  type AiParsed,
  type AiPostInput,
  type AiReviewMeta,
} from './parse';
import { modelKey } from './models';

type ChatCall = { ok: true; text: string } | { ok: false; error: string };

/** One OpenAI-style chat completion with a text or image-part content payload. */
async function chatCompletion(env: Env, spec: AiModelConfig, model: string, content: string | unknown[]): Promise<ChatCall> {
  if (!spec.baseUrl) return { ok: false, error: `${spec.name} has no baseUrl` };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const key = modelKey(env, spec);
  if (key) headers.authorization = `Bearer ${key}`;
  try {
    const res = await fetch(spec.baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content }],
        temperature: 0,
        max_tokens: 700,
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const body = await res.text();
    if (!res.ok) return { ok: false, error: `${spec.name} API error HTTP ${res.status}: ${extractErrorMessage(body).slice(0, 180)}` };
    let json: { choices?: Array<{ message?: { content?: unknown } }> };
    try {
      json = JSON.parse(body) as typeof json;
    } catch {
      return { ok: false, error: `${spec.name} returned non-JSON` };
    }
    const text = openAiContentText(json.choices?.[0]?.message?.content);
    if (!text.trim()) return { ok: false, error: `${spec.name} returned an empty reply` };
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: `${spec.name} request failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export async function reviewWithOpenAiCompatible(
  env: Env,
  spec: AiModelConfig,
  model: string,
  parsed: AiParsed,
  input: AiPostInput,
  images: string[],
  marketPrice: number | null,
  at: string,
): Promise<AiReview> {
  const meta: AiReviewMeta = { provider: 'openai-compatible', model, imageCount: images.length, imagesRead: 0, at };
  if (!spec.baseUrl) return unavailableReview(meta, `${spec.name} has no baseUrl`);

  const inline = spec.vision && images.length > 0 ? await loadInlineImages(images) : [];
  const canSeeImages = !!spec.vision && images.length > 0;
  const imagesRead = canSeeImages ? inline.length : 0;
  const metaWithImages: AiReviewMeta = { ...meta, imagesRead };
  const prompt = buildAiPrompt({
    text: input.text,
    parsed,
    imageCount: images.length,
    imagesAvailable: inline.length,
    canSeeImages,
    checks: computeQuantChecks(parsed, marketPrice),
  });
  const content =
    inline.length > 0
      ? [{ type: 'text', text: prompt }, ...inline.map((img) => ({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } }))]
      : prompt;
  const r = await chatCompletion(env, spec, model, content);
  if (!r.ok) return unavailableReview(metaWithImages, r.error);
  return parseAiReview(r.text, metaWithImages);
}

/** Plain text completion for the AI fill rescue. */
export async function completeWithOpenAiCompatible(env: Env, spec: AiModelConfig, model: string, prompt: string): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  return chatCompletion(env, spec, model, prompt);
}
