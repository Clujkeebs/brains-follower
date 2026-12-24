import { describe, expect, it } from 'vitest';
import {
  clearSessionCookie,
  cronKeyConfigured,
  cronKeyMatches,
  createSessionToken,
  parseCookies,
  SESSION_COOKIE,
  SESSION_TTL_SEC,
  sessionCookie,
  timingSafeEqual,
  verifySessionToken,
} from '../src/worker/auth';

describe('session tokens', () => {
  it('round-trips and rejects tampering, wrong secrets and expiry', async () => {
    const now = 1_800_000_000_000;
    const token = await createSessionToken('test-password-value', 3600, now);
    expect(await verifySessionToken('test-password-value', token, now)).toBe(true);
    expect(await verifySessionToken('test-password-value', token, now + 3_599_000)).toBe(true);
    expect(await verifySessionToken('test-password-value', token, now + 3_600_001)).toBe(false);
    expect(await verifySessionToken('other-password', token, now)).toBe(false);

    const [exp, sig] = token.split('.');
    expect(await verifySessionToken('test-password-value', `${Number(exp) + 100}.${sig}`, now)).toBe(false);
    expect(await verifySessionToken('test-password-value', `${exp}.${'0'.repeat(64)}`, now)).toBe(false);
    expect(await verifySessionToken('test-password-value', 'garbage', now)).toBe(false);
    expect(await verifySessionToken('', token, now)).toBe(false);
  });

  it('builds a long-lived HttpOnly cookie for remember me and a session cookie otherwise', async () => {
    const token = await createSessionToken('pw');
    const remembered = sessionCookie(token, { remember: true, secure: true });
    expect(remembered).toContain(`${SESSION_COOKIE}=${token}`);
    expect(remembered).toContain('Path=/');
    expect(remembered).toContain('HttpOnly');
    expect(remembered).toContain('SameSite=Lax');
    expect(remembered).toContain('Secure');
    expect(remembered).toContain(`Max-Age=${SESSION_TTL_SEC}`);
    expect(SESSION_TTL_SEC).toBe(180 * 24 * 60 * 60);

    const temporary = sessionCookie(token, { remember: false, secure: false });
    expect(temporary).not.toContain('Max-Age');
    expect(temporary).not.toContain('Secure');

    expect(clearSessionCookie(true)).toContain('Max-Age=0');
    expect(clearSessionCookie(false)).not.toContain('Secure');
  });

  it('parses cookies and compares strings safely', () => {
    const cookies = parseCookies(`a=1; ${SESSION_COOKIE}=abc.def; a=2`);
    expect(cookies[SESSION_COOKIE]).toBe('abc.def');
    expect(cookies.a).toBe('1');
    expect(parseCookies(null)).toEqual({});
    expect(timingSafeEqual('test-password-value', 'test-password-value')).toBe(true);
    expect(timingSafeEqual('test-password-value', 'other-password')).toBe(false);
    expect(timingSafeEqual('x', 'xy')).toBe(false);
  });

  it('accepts either scheduler key and rejects empty or wrong keys', () => {
    expect(cronKeyConfigured([undefined, '  '])).toBe(false);
    expect(cronKeyConfigured([undefined, 'second-key'])).toBe(true);
    expect(cronKeyMatches('first-key', ['first-key', 'second-key'])).toBe(true);
    expect(cronKeyMatches('second-key', ['first-key', ' second-key '])).toBe(true);
    expect(cronKeyMatches('third-key', ['first-key', 'second-key'])).toBe(false);
    expect(cronKeyMatches('', ['first-key'])).toBe(false);
    expect(cronKeyMatches('anything', [undefined, ''])).toBe(false);
  });
});
