// Bring-your-own keys: each person saves their own AI key and their own exchange API key
// (Kraken on a Kraken site, Bybit on a Bybit site).
//
// Rules:
//  - Secrets are encrypted with AES-256-GCM before they are stored in D1. The browser only ever
//    gets a hint (the last 4 characters) and whether a key is set.
//  - The encryption key is derived (HKDF-SHA256) from KEYS_SECRET, else OWNER_TOKEN, else CRON_KEY.
//    Nothing is stored when the site has no secret at all.
//  - A key is tested with a real balance read before it is saved. Keys must be trade-only:
//    the desk never needs withdrawal permission and tells every person to keep it off.
//  - Saved keys are tied to the venue that tested them. Keys from another venue are ignored
//    (the desk stays on paper) until keys for the current venue are saved.
//  - Removing a key switches that person's desk back to paper at once.

import { normalizeBaseUrl, type AiModelConfig } from '../../config/models';
import type { UserKeys } from '../../lib/types';
import type { Env } from '../env';
import { exchangeVenue, getExchange, venueLabel, type ExchangeCreds } from '../exchange/registry';
import { ActionError } from './common';

/** AI providers a person can pick with one press. `custom` takes any OpenAI-compatible address. */
export const AI_KEY_PROVIDERS: Array<{ key: string; label: string; baseUrl: string; model: string }> = [
  { key: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' },
  { key: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { key: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  { key: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
  { key: 'custom', label: 'Other OpenAI-compatible service', baseUrl: '', model: '' },
];

const PROVIDER_KEYS = new Set(AI_KEY_PROVIDERS.map((p) => p.key));

function b64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function bytesFromB64(raw: string): Uint8Array<ArrayBuffer> {
  const bin = atob(raw.trim());
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function keyMaterial(env: Env): string {
  const secret = (env.KEYS_SECRET || env.OWNER_TOKEN || env.CRON_KEY || '').trim();
  if (!secret) {
    throw new ActionError('Key storage is not set up on this site. Add OWNER_TOKEN (or KEYS_SECRET) in Sites → Secrets first.', 503);
  }
  return secret;
}

async function aesKey(env: Env, usage: KeyUsage[]): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(keyMaterial(env)), 'HKDF', false, ['deriveKey']);
  const params: HkdfParams = {
    name: 'HKDF',
    hash: 'SHA-256',
    salt: enc.encode('signaldek-user-keys'),
    info: enc.encode('bring-your-own-keys-v1'),
  };
  return crypto.subtle.deriveKey(params, base, { name: 'AES-GCM', length: 256 }, false, usage);
}

/** Encrypt one secret as "v1.<iv>.<ciphertext>" (base64 parts). */
export async function encryptSecret(env: Env, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(env, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain)));
  return `v1.${b64(iv)}.${b64(ct)}`;
}

export async function decryptSecret(env: Env, packed: string): Promise<string> {
  const [ver, iv, ct] = String(packed || '').split('.');
  if (ver !== 'v1' || !iv || !ct) throw new ActionError('The saved key cannot be read. Save it again in Settings → My keys.', 500);
  const key = await aesKey(env, ['decrypt']);
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytesFromB64(iv) }, key, bytesFromB64(ct));
    return new TextDecoder().decode(pt);
  } catch {
    throw new ActionError('The saved key cannot be read. Save it again in Settings → My keys.', 500);
  }
}

const hintOf = (key: string): string => `••••${key.slice(-4)}`;

// ---------------------------------------------------------------------------
// AI key
// ---------------------------------------------------------------------------

export async function saveUserAiKey(env: Env, userId: string, body: Record<string, unknown>): Promise<UserKeys> {
  const providerKey = String(body.provider ?? 'custom').trim().toLowerCase() || 'custom';
  if (!PROVIDER_KEYS.has(providerKey)) throw new ActionError('Choose an AI provider from the list');
  const preset = AI_KEY_PROVIDERS.find((p) => p.key === providerKey);
  const rawUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl : preset?.baseUrl ?? '';
  const baseUrl = normalizeBaseUrl(rawUrl);
  if (!baseUrl) throw new ActionError('Enter the AI provider address, for example https://api.openai.com/v1');
  const host = new URL(baseUrl).hostname.toLowerCase();
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (!baseUrl.startsWith('https://') && !local) throw new ActionError('The AI address must start with https://');
  const model = typeof body.model === 'string' ? body.model.trim().slice(0, 120) : '';
  if (!model) throw new ActionError('Enter the model id, for example gpt-4.1-mini');
  const key = typeof body.key === 'string' ? body.key.trim() : '';
  if (key.length < 8 || key.length > 400) throw new ActionError('Enter your AI provider API key');
  if (/\s/.test(key)) throw new ActionError('The AI key must not contain spaces');
  const enc = await encryptSecret(env, key);
  await env.DB.prepare(
    `INSERT INTO user_ai (user_id, provider, base_url, model, key_enc, key_hint, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET provider = excluded.provider, base_url = excluded.base_url, model = excluded.model, key_enc = excluded.key_enc, key_hint = excluded.key_hint, updated_at = excluded.updated_at`,
  )
    .bind(userId, providerKey, baseUrl, model, enc, hintOf(key), new Date().toISOString())
    .run();
  return userKeysStatus(env, userId);
}

export async function removeUserAiKey(env: Env, userId: string): Promise<UserKeys> {
  await env.DB.prepare(`DELETE FROM user_ai WHERE user_id = ?`).bind(userId).run();
  return userKeysStatus(env, userId);
}

/** The person's own AI model, ready for the provider code. Null when they have not added a key. */
export async function getUserAiSpec(env: Env, userId: string): Promise<AiModelConfig | null> {
  const row = await env.DB.prepare(`SELECT base_url, model, key_enc FROM user_ai WHERE user_id = ?`).bind(userId).first<{ base_url: string; model: string; key_enc: string }>();
  if (!row) return null;
  try {
    const apiKey = await decryptSecret(env, row.key_enc);
    return { name: 'Your AI key', provider: 'openai-compatible', baseUrl: String(row.base_url), model: String(row.model), apiKey, custom: true };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Exchange key (Kraken or Bybit, whichever the site uses)
// ---------------------------------------------------------------------------

/** Venue id saved with a key row. Unimplemented exchange names keep their raw name. */
function keyVenue(env: Env): string {
  return exchangeVenue(env) ?? ((env.EXCHANGE || 'kraken').trim().toLowerCase() || 'kraken');
}

function cleanExchangeBody(env: Env, body: Record<string, unknown>): ExchangeCreds {
  const label = venueLabel(env);
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  const secret = typeof body.apiSecret === 'string' ? body.apiSecret.trim() : '';
  if (apiKey.length < 8 || apiKey.length > 200 || /\s/.test(apiKey)) throw new ActionError(`Enter your ${label} API key`);
  if (secret.length < 16 || secret.length > 400 || /\s/.test(secret)) throw new ActionError(`Enter your ${label} API secret`);
  return { apiKey, secret };
}

/** Check an exchange key pair with a real balance read. Throws a readable error when the venue refuses. */
export async function verifyExchangeKeys(env: Env, creds: ExchangeCreds): Promise<number | null> {
  const label = venueLabel(env);
  const ex = getExchange(env, creds);
  if (!ex) throw new ActionError(`${label} is not available on this site`);
  const cash = await ex.getCash();
  if (!cash.ok || !cash.data) {
    const hint =
      exchangeVenue(env) === 'bybit'
        ? 'Check that the key has Contract (Orders & Positions) and Account read permission, and is not expired or IP-locked.'
        : 'Check that Query Funds is allowed on the key.';
    throw new ActionError(`${label} did not accept these keys: ${cash.error || 'balance request failed'}. ${hint}`, 400);
  }
  return Number(cash.data.USD) + Number(cash.data.USDT) + Number(cash.data.USDC);
}

/** Backwards-compatible name for the Kraken-only helper. */
export const verifyKrakenKeys = verifyExchangeKeys;

export async function saveUserExchangeKeys(env: Env, userId: string, body: Record<string, unknown>): Promise<UserKeys> {
  const creds = cleanExchangeBody(env, body);
  await verifyExchangeKeys(env, creds);
  const keyEnc = await encryptSecret(env, creds.apiKey);
  const secretEnc = await encryptSecret(env, creds.secret);
  await env.DB.prepare(
    `INSERT INTO user_exchange (user_id, venue, api_key_enc, api_secret_enc, key_hint, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET venue = excluded.venue, api_key_enc = excluded.api_key_enc, api_secret_enc = excluded.api_secret_enc, key_hint = excluded.key_hint, updated_at = excluded.updated_at`,
  )
    .bind(userId, keyVenue(env), keyEnc, secretEnc, hintOf(creds.apiKey), new Date().toISOString())
    .run();
  return userKeysStatus(env, userId);
}

export async function getUserExchangeCreds(env: Env, userId: string): Promise<ExchangeCreds | null> {
  const row = await env.DB.prepare(`SELECT api_key_enc, api_secret_enc, venue FROM user_exchange WHERE user_id = ?`).bind(userId).first<{ api_key_enc: string; api_secret_enc: string; venue?: string }>();
  if (!row) return null;
  // Keys saved for another venue (for example old Kraken keys on a Bybit site) are ignored: paper only.
  if (String(row.venue ?? 'kraken') !== keyVenue(env)) return null;
  try {
    return { apiKey: await decryptSecret(env, row.api_key_enc), secret: await decryptSecret(env, row.api_secret_enc) };
  } catch {
    return null;
  }
}

export async function hasUserExchange(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT user_id FROM user_exchange WHERE user_id = ? AND venue = ?`).bind(userId, keyVenue(env)).first();
  return row !== null;
}

/** Remove the keys. A member desk goes back to paper at once, so nothing trades live without keys. */
export async function removeUserExchangeKeys(env: Env, userId: string): Promise<UserKeys> {
  const member = await env.DB.prepare(`SELECT settings FROM members WHERE user_id = ?`).bind(userId).first<{ settings: string }>();
  let live = false;
  if (member) {
    try {
      live = (JSON.parse(String(member.settings ?? '{}')) as { mode?: string }).mode === 'live';
    } catch {
      /* unreadable settings: mapMember keeps the desk on paper anyway */
    }
  }
  const label = venueLabel(env);
  if (live) throw new ActionError(`Switch your desk back to paper before you remove your ${label} key.`);
  const open = await env.DB.prepare(`SELECT COUNT(*) AS n FROM member_positions WHERE user_id = ? AND mode = 'live' AND status IN ('open', 'pending')`).bind(userId).first<{ n: number }>();
  if (Number(open?.n ?? 0) > 0) throw new ActionError(`You still have live positions or live limit orders. Close or cancel them before you remove your ${label} key.`);
  await env.DB.prepare(`DELETE FROM user_exchange WHERE user_id = ?`).bind(userId).run();
  if (member) {
    try {
      const stored = JSON.parse(String(member.settings ?? '{}')) as Record<string, unknown>;
      stored.mode = 'paper';
      stored.live_confirmed_trade_only = false;
      stored.live_enabled_at = null;
      await env.DB.prepare(`UPDATE members SET settings = ? WHERE user_id = ?`).bind(JSON.stringify(stored), userId).run();
    } catch {
      /* an unreadable settings blob is ignored; mapMember keeps the desk on paper anyway */
    }
  }
  return userKeysStatus(env, userId);
}

// ---------------------------------------------------------------------------
// Status for the dashboard (hints only, never secrets)
// ---------------------------------------------------------------------------

export async function userKeysStatus(env: Env, userId: string): Promise<UserKeys> {
  const [ai, ex] = await Promise.all([
    env.DB.prepare(`SELECT base_url, model, key_hint FROM user_ai WHERE user_id = ?`).bind(userId).first<{ base_url: string; model: string; key_hint: string }>(),
    env.DB.prepare(`SELECT key_hint FROM user_exchange WHERE user_id = ? AND venue = ?`).bind(userId, keyVenue(env)).first<{ key_hint: string }>(),
  ]);
  return {
    ai: ai ? { configured: true, baseUrl: String(ai.base_url), model: String(ai.model), hint: String(ai.key_hint ?? '') } : null,
    exchange: ex ? { configured: true, hint: String(ex.key_hint ?? '') } : null,
  };
}
