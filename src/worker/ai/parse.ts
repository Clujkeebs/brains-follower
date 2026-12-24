// Shared pieces for every AI provider: review parsing, inline images and reply helpers.

import type { AiProvider, AiReview, SignalRow } from '../../lib/types';
import { fetchTelegramImage } from '../telegram';

export const MAX_IMAGES = 2;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface AiPostInput {
  text: string;
  images: string[];
}

export interface AiReviewMeta {
  provider: AiProvider;
  model: string | null;
  imageCount: number;
  imagesRead: number;
  at?: string;
}

export interface AiParsed {
  kind: string;
  pair: string | null;
  direction: string | null;
  entryType: string | null;
  entry: number | null;
  entryLow: number | null;
  entryHigh: number | null;
  stopLoss: number | null;
  takeProfits: number[];
  leverage: number | null;
}

export function parsedFromSignal(sig: SignalRow): AiParsed {
  return {
    kind: sig.kind,
    pair: sig.pair,
    direction: sig.direction,
    entryType: sig.entry_type,
    entry: sig.entry,
    entryLow: sig.entry_low,
    entryHigh: sig.entry_high,
    stopLoss: sig.stop_loss,
    takeProfits: sig.take_profits,
    leverage: sig.leverage,
  };
}

export function unavailableReview(meta: AiReviewMeta, error: string): AiReview {
  return {
    verdict: 'unavailable',
    confidence: 0,
    summary: '',
    reasons: [],
    image_read: null,
    provider: meta.provider,
    model: meta.model,
    images_read: meta.imagesRead,
    at: meta.at ?? new Date().toISOString(),
    error,
  };
}

/** Parse the model reply into an AiReview. Garbage in means "unavailable" so nothing passes by accident. */
export function parseAiReview(raw: string, meta: AiReviewMeta): AiReview {
  const at = meta.at ?? new Date().toISOString();
  let s = raw.trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return unavailableReview({ ...meta, at }, 'AI reply was not JSON');
  let obj: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(s.slice(start, end + 1));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    obj = v as Record<string, unknown>;
  } catch {
    return unavailableReview({ ...meta, at }, 'AI reply was not valid JSON');
  }
  const verdictRaw = String(obj.verdict ?? '').trim().toLowerCase();
  if (verdictRaw !== 'take' && verdictRaw !== 'skip') {
    return unavailableReview({ ...meta, at }, 'AI reply had no take/skip verdict');
  }
  let conf = Number(obj.confidence);
  if (!Number.isFinite(conf)) conf = 0;
  if (conf > 1) conf = conf / 100;
  conf = Math.max(0, Math.min(1, conf));
  const reasons = Array.isArray(obj.reasons)
    ? obj.reasons
        .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        .slice(0, 4)
        .map((r) => r.trim().slice(0, 200))
    : [];
  const imageRead = typeof obj.image_read === 'string' && obj.image_read.trim() ? obj.image_read.trim().slice(0, 240) : null;
  const summary = String(obj.summary ?? '').trim().slice(0, 300) || (verdictRaw === 'take' ? 'AI approved this signal.' : 'AI rejected this signal.');
  return {
    verdict: verdictRaw,
    confidence: Math.round(conf * 100) / 100,
    summary,
    reasons,
    image_read: imageRead,
    provider: meta.provider,
    model: meta.model,
    images_read: meta.imagesRead,
    at,
    error: null,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export interface InlineImage {
  mime: string;
  data: string;
}

/** Download up to 2 Telegram images and turn them into base64 for vision models. Unreadable images are skipped. */
export async function loadInlineImages(images: string[]): Promise<InlineImage[]> {
  const out: InlineImage[] = [];
  for (const url of images.slice(0, MAX_IMAGES)) {
    try {
      const img = await fetchTelegramImage(url, MAX_IMAGE_BYTES);
      out.push({ mime: img.mime, data: bytesToBase64(img.bytes) });
    } catch {
      // An unreadable image must not block the text review; the prompt reports how many loaded.
    }
  }
  return out;
}

/** Text from an OpenAI-style message content (string or array of {text} parts). */
export function openAiContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
      .join('');
  }
  return '';
}

/** Readable error line from an OpenAI-style error body. */
export function extractErrorMessage(body: string): string {
  try {
    const v = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    if (typeof v.error === 'string') return v.error;
    if (v.error && typeof v.error === 'object' && typeof v.error.message === 'string') return v.error.message;
    if (typeof v.message === 'string') return v.message;
  } catch {
    // plain text body
  }
  return body.replace(/\s+/g, ' ').trim();
}

/** Human-readable error from a Kilo (OpenAI-style) error body. */
export function kiloErrorDetail(body: string): string {
  try {
    const v = JSON.parse(body) as {
      error?: { message?: string; code?: number; metadata?: { raw?: string; provider_name?: string } } | string;
    };
    const err = v.error;
    if (typeof err === 'string') return err.replace(/\s+/g, ' ').trim().slice(0, 200);
    if (err && typeof err === 'object') {
      let msg = err.message || 'error';
      if (err.metadata?.raw) {
        try {
          const raw = JSON.parse(err.metadata.raw) as { error?: { message?: string } };
          if (raw.error?.message) msg += `: ${raw.error.message}`;
        } catch {
          if (err.metadata.raw.length < 200) msg += `: ${err.metadata.raw}`;
        }
      }
      if (err.metadata?.provider_name) msg += ` [${err.metadata.provider_name}]`;
      return msg.replace(/\s+/g, ' ').trim().slice(0, 240);
    }
  } catch {
    // plain text body
  }
  return body.replace(/\s+/g, ' ').trim().slice(0, 200);
}
