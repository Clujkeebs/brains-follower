import { describe, expect, it } from 'vitest';
import {
  buildAiPrompt,
  computeQuantChecks,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_KILO_MODEL,
  getAiStatus,
  isKiloRegionBlock,
  isPollinationsRegionBlock,
  kiloBackoffMs,
  kiloErrorDetail,
  parseAiReview,
  pollinationsRetryMs,
} from '../src/worker/ai';
import type { Env } from '../src/worker/env';

const meta = { provider: 'pollinations' as const, model: 'openai-fast', imageCount: 0, imagesRead: 0, at: '2026-12-23T00:00:00.000Z' };

describe('parseAiReview', () => {
  it('parses a take verdict and normalizes confidence', () => {
    const r = parseAiReview(
      '{"verdict":"TAKE","confidence":82,"summary":"Clean long.","reasons":["levels ok","RR 2.1"],"image_read":""}',
      meta,
    );
    expect(r.verdict).toBe('take');
    expect(r.confidence).toBe(0.82);
    expect(r.summary).toBe('Clean long.');
    expect(r.reasons).toEqual(['levels ok', 'RR 2.1']);
    expect(r.image_read).toBeNull();
    expect(r.error).toBeNull();
    expect(r.at).toBe(meta.at);
  });

  it('parses fenced JSON and fractional confidence', () => {
    const r = parseAiReview(
      '```json\n{"verdict":"skip","confidence":0.4,"summary":"Too vague","reasons":["no stop"]}\n```',
      meta,
    );
    expect(r.verdict).toBe('skip');
    expect(r.confidence).toBe(0.4);
  });

  it('fails closed to unavailable for garbage, missing verdict or non-JSON', () => {
    for (const raw of ['', 'I think it is fine', '{"verdict":"maybe","confidence":90}', '{broken']) {
      const r = parseAiReview(raw, meta);
      expect(r.verdict).toBe('unavailable');
      expect(r.confidence).toBe(0);
      expect(r.error).toBeTruthy();
    }
  });

  it('only accepts the exact take/skip verdicts and caps confidence at 1', () => {
    const take = parseAiReview('{"verdict":" take ","confidence":250,"summary":"ok"}', {
      ...meta,
      provider: 'gemini',
      model: 'g',
      imageCount: 2,
      imagesRead: 1,
    });
    expect(take.verdict).toBe('take');
    expect(take.confidence).toBe(1);
    expect(take.provider).toBe('gemini');
    expect(take.images_read).toBe(1);

    const other = parseAiReview('{"verdict":"buy","confidence":99,"summary":"ok"}', meta);
    expect(other.verdict).toBe('unavailable');
  });
});

describe('buildAiPrompt', () => {
  const parsed = {
    kind: 'signal',
    pair: 'BTC',
    direction: 'long',
    entryType: 'market',
    entry: null,
    entryLow: null,
    entryHigh: null,
    stopLoss: 43687,
    takeProfits: [48379],
    leverage: null,
  };

  it('includes text, parsed levels, the pre-checks and the image rule for a text-only provider', () => {
    const p = buildAiPrompt({
      text: '#BTC long cmp Sl 43687 Tp 48379',
      parsed,
      imageCount: 1,
      imagesAvailable: 0,
      canSeeImages: false,
      checks: computeQuantChecks(parsed, 45000),
    });
    expect(p).toContain('#BTC long cmp Sl 43687 Tp 48379');
    expect(p).toContain('"stopLoss":43687');
    expect(p).toContain('entryType "market"');
    expect(p).toContain('do not skip a clean signal just because its entry is written as cmp/market');
    expect(p).toContain('- entryUsed: 45000 (current market price');
    expect(p).toContain('- stopLossSide: valid');
    expect(p).toContain('- targetsSide: valid');
    expect(p).toContain('- rewardRisk: 2.57');
    expect(p).toContain('You cannot see them');
    expect(p).toContain('"verdict"');
  });

  it('tells the AI when the reference price is missing and how many images loaded', () => {
    const noPrice = buildAiPrompt({
      text: 'x',
      parsed,
      imageCount: 0,
      imagesAvailable: 0,
      canSeeImages: true,
      checks: computeQuantChecks(parsed, null),
    });
    expect(noPrice).toContain('- entryUsed: null');
    expect(noPrice).toContain('- stopLossSide: unknown');
    expect(noPrice).toContain('- rewardRisk: null');
    expect(noPrice).not.toContain('Attached Telegram images');

    const partial = buildAiPrompt({
      text: 'x',
      parsed,
      imageCount: 2,
      imagesAvailable: 1,
      canSeeImages: true,
      checks: computeQuantChecks(parsed, null),
    });
    expect(partial).toContain('Only 1 could be loaded');
    const full = buildAiPrompt({
      text: 'x',
      parsed,
      imageCount: 2,
      imagesAvailable: 2,
      canSeeImages: true,
      checks: computeQuantChecks(parsed, null),
    });
    expect(full).toContain('They are attached to this message');
  });
});

describe('computeQuantChecks', () => {
  const base = { direction: 'long', entryType: 'market', entry: null, entryLow: null, entryHigh: null, stopLoss: 40000, takeProfits: [55000] };

  it('checks sides and reward:risk for a market long at the reference price', () => {
    const c = computeQuantChecks(base, 46350);
    expect(c.entryUsed).toBe(46350);
    expect(c.entrySource).toBe('market price');
    expect(c.stopLossSide).toBe('valid');
    expect(c.targetsSide).toBe('valid');
    expect(c.rewardRisk).toBe(1.36);
  });

  it('flags a stop on the wrong side and does not compute reward:risk', () => {
    const c = computeQuantChecks({ ...base, stopLoss: 50000 }, 46350);
    expect(c.stopLossSide).toBe('invalid');
    expect(c.targetsSide).toBe('valid');
    expect(c.rewardRisk).toBeNull();
  });

  it('flags a target on the wrong side', () => {
    const c = computeQuantChecks({ ...base, takeProfits: [45000, 55000] }, 46350);
    expect(c.stopLossSide).toBe('valid');
    expect(c.targetsSide).toBe('invalid');
    expect(c.rewardRisk).toBeNull();
  });

  it('is unknown without a reference price and works for short, limit and range entries', () => {
    const none = computeQuantChecks(base, null);
    expect(none.entryUsed).toBeNull();
    expect(none.stopLossSide).toBe('unknown');
    expect(none.targetsSide).toBe('unknown');
    expect(none.rewardRisk).toBeNull();

    const short = computeQuantChecks({ ...base, direction: 'short', stopLoss: 50000, takeProfits: [40000, 30000] }, 46350);
    expect(short.stopLossSide).toBe('valid');
    expect(short.targetsSide).toBe('valid');
    expect(short.rewardRisk).toBe(1.74);

    const limit = computeQuantChecks({ direction: 'long', entryType: 'limit', entry: 100, entryLow: null, entryHigh: null, stopLoss: 90, takeProfits: [120, 140] }, 50);
    expect(limit.entryUsed).toBe(100);
    expect(limit.entrySource).toBe('planned entry');
    expect(limit.rewardRisk).toBe(2);

    const range = computeQuantChecks({ direction: 'short', entryType: 'range', entry: null, entryLow: 100, entryHigh: 110, stopLoss: 120, takeProfits: [80] }, 50);
    expect(range.entryUsed).toBe(100);
    expect(range.stopLossSide).toBe('valid');
    expect(range.rewardRisk).toBe(1);
  });
});

describe('pollinationsRetryMs', () => {
  it('retries transient 5xx once with a capped delay and never retries rate limits or 200', () => {
    expect(pollinationsRetryMs(503, null)).toBe(10_000);
    expect(pollinationsRetryMs(502, '10')).toBe(10_000);
    expect(pollinationsRetryMs(503, '60')).toBe(12_000);
    expect(pollinationsRetryMs(500, '1')).toBe(2_000);
    expect(pollinationsRetryMs(500, 'abc')).toBe(10_000);
    expect(pollinationsRetryMs(429, '10')).toBeNull();
    expect(pollinationsRetryMs(402, '10')).toBeNull();
    expect(pollinationsRetryMs(200, null)).toBeNull();
  });
});

describe('isPollinationsRegionBlock', () => {
  it('detects only the 503 Classic API limit reply that Pollinations uses for refused Cloudflare regions', () => {
    expect(isPollinationsRegionBlock(503, 'The Classic API is at its limit right now. Retry after 10s')).toBe(true);
    expect(isPollinationsRegionBlock(503, 'upstream provider failed')).toBe(false);
    expect(isPollinationsRegionBlock(402, 'The Classic API is at its limit right now')).toBe(false);
    expect(isPollinationsRegionBlock(200, 'The Classic API is at its limit right now')).toBe(false);
  });
});

describe('getAiStatus', () => {
  it('uses free Kilo models out of the box when no key is set', () => {
    const base = {} as Env;
    const st = getAiStatus(base);
    expect(st.provider).toBe('kilo');
    expect(st.model).toBe(DEFAULT_KILO_MODEL);
    expect(st.ready).toBe(true);
    expect(st.vision).toBe(false);
    expect(st.note).toContain('KILO_API_KEY');
    expect(st.note).toContain('vision model');
    expect(getAiStatus({ ...base, KILO_MODEL: 'custom/model:free' }).model).toBe('custom/model:free');
  });

  it('falls back to Pollinations when Kilo is rate limited or region blocked', () => {
    for (const problem of ['region', 'rate_limited'] as const) {
      const st = getAiStatus({} as Env, { kilo: problem });
      expect(st.provider).toBe('pollinations');
      expect(st.ready).toBe(true);
      expect(st.model).toBe('openai-fast');
      expect(st.note).toContain('fallback');
    }
  });

  it('keeps Kilo ready when only Pollinations is down', () => {
    const st = getAiStatus({} as Env, { pollinations: 'region' });
    expect(st.provider).toBe('kilo');
    expect(st.ready).toBe(true);
  });

  it('reports not ready when both keyless providers are down and suggests the free keys', () => {
    const st = getAiStatus({} as Env, { kilo: 'region', pollinations: 'rate_limited' });
    expect(st.ready).toBe(false);
    expect(st.provider).toBe('kilo');
    expect(st.note).toContain('KILO_API_KEY');
    expect(st.note).toContain('GEMINI_API_KEY');
  });

  it('prefers Gemini when a key is set, whatever the keyless problems are', () => {
    const base = {} as Env;
    const gemini = getAiStatus({ ...base, GEMINI_API_KEY: 'k' }, { kilo: 'region', pollinations: 'region' });
    expect(gemini.provider).toBe('gemini');
    expect(gemini.model).toBe(DEFAULT_GEMINI_MODEL);
    expect(gemini.vision).toBe(true);
    expect(gemini.ready).toBe(true);

    const custom = getAiStatus({ ...base, GEMINI_API_KEY: 'k', GEMINI_MODEL: 'gemini-custom' });
    expect(custom.model).toBe('gemini-custom');
  });
});

describe('Kilo helpers', () => {
  it('detects only explicit region refusals', () => {
    expect(isKiloRegionBlock(403, '{"error":{"message":"Not available in your region"}}')).toBe(true);
    expect(isKiloRegionBlock(451, 'Unavailable for legal reasons')).toBe(true);
    expect(isKiloRegionBlock(403, '{"error":{"message":"Invalid API key"}}')).toBe(false);
    expect(isKiloRegionBlock(503, 'region')).toBe(false);
  });

  it('computes the rate-limit backoff from Retry-After with bounds', () => {
    expect(kiloBackoffMs(null)).toBe(5 * 60_000);
    expect(kiloBackoffMs('abc')).toBe(5 * 60_000);
    expect(kiloBackoffMs('120')).toBe(120_000);
    expect(kiloBackoffMs('5')).toBe(30_000);
    expect(kiloBackoffMs('99999')).toBe(60 * 60_000);
  });

  it('extracts readable error details from Kilo error bodies', () => {
    const body = JSON.stringify({
      error: {
        message: 'Provider returned error',
        code: 503,
        metadata: { raw: '{"error":{"message":"content safety screening is temporarily unavailable"}}', provider_name: 'Nvidia' },
      },
    });
    const detail = kiloErrorDetail(body);
    expect(detail).toContain('content safety screening is temporarily unavailable');
    expect(detail).toContain('[Nvidia]');
    expect(kiloErrorDetail('plain text error')).toBe('plain text error');
  });
});
