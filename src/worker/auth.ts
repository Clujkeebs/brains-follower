// Password session cookies for the dashboard lock.
// The session token is signed with a key derived from OWNER_TOKEN, so changing the
// password invalidates every remembered device.

export const SESSION_COOKIE = 'bf_session';
export const SESSION_TTL_SEC = 180 * 24 * 60 * 60;

const enc = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** True when at least one scheduler key (CRON_KEY or CRON_KEY_2) is configured. */
export function cronKeyConfigured(keys: Array<string | undefined>): boolean {
  return keys.some((k) => !!(k || '').trim());
}

/** Check a scheduler key against every configured key without leaking which one matched. */
export function cronKeyMatches(candidate: string, keys: Array<string | undefined>): boolean {
  if (!candidate) return false;
  let ok = false;
  for (const key of keys) {
    const trimmed = (key || '').trim();
    if (trimmed && timingSafeEqual(candidate, trimmed)) ok = true;
  }
  return ok;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(`bf-session-key:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return toHex(sig);
}

export async function createSessionToken(secret: string, ttlSec = SESSION_TTL_SEC, nowMs = Date.now()): Promise<string> {
  const exp = Math.floor(nowMs / 1000) + Math.max(60, Math.floor(ttlSec));
  const sig = await hmacHex(secret, `v1:${exp}`);
  return `${exp}.${sig}`;
}

export async function verifySessionToken(secret: string, token: string, nowMs = Date.now()): Promise<boolean> {
  if (!secret) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const expRaw = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^\d{1,12}$/.test(expRaw) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp * 1000 <= nowMs) return false;
  const expected = await hmacHex(secret, `v1:${exp}`);
  return timingSafeEqual(sig, expected);
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (name && !(name in out)) {
      try {
        out[name] = decodeURIComponent(value);
      } catch {
        out[name] = value;
      }
    }
  }
  return out;
}

export function sessionCookie(token: string, opts: { remember: boolean; secure: boolean }): string {
  const parts = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (opts.remember) parts.push(`Max-Age=${SESSION_TTL_SEC}`);
  if (opts.secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie(secure: boolean): string {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
