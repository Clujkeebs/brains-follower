import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_MODELS,
  DEFAULT_KILO_MODEL,
  addCustomModel,
  completeWithAi,
  getAiStatus,
  loadCustomModels,
  modelIdFor,
  modelUsable,
  normalizeCustomModel,
  removeCustomModel,
  reviewSignalPost,
  type AiModelConfig,
} from '../src/worker/ai';
import type { SignalRow } from '../src/lib/types';
import type { Env } from '../src/worker/env';

/** Tiny in-memory D1 stand-in for the meta table (enough for the AI model flags). */
function makeEnv(extra: Record<string, string> = {}) {
  const meta: Record<string, string> = {};
  const db = {
    batch: async () => [],
    prepare(sql: string) {
      const make = (args: unknown[]) => ({
        first: async () => {
          if (/SELECT value FROM meta WHERE key/.test(sql)) {
            const key = String(args[0]);
            return key in meta ? { value: meta[key] } : null;
          }
          return null;
        },
        run: async () => {
          if (/INSERT INTO meta/.test(sql) || /UPDATE meta/.test(sql)) {
            const key = String(args[0]);
            if (args.length >= 2) meta[key] = String(args[1]);
          }
          return { meta: { changes: 1 } };
        },
        all: async () => ({ results: [] }),
      });
      return Object.assign(make([]), { bind: (...args: unknown[]) => make(args) });
    },
  };
  return { env: { DB: db, ...extra } as unknown as Env, meta };
}

function signal(over: Partial<SignalRow> = {}): SignalRow {
  return {
    id: 1,
    message_id: 1,
    channel: 'brainssignals',
    kind: 'signal',
    // pair null keeps referencePrice offline; the prompt still works with a null market price.
    pair: null,
    direction: 'long',
    entry_type: 'market',
    entry: null,
    entry_low: null,
    entry_high: null,
    stop_loss: 90,
    take_profits: [120],
    leverage: null,
    confidence: 1,
    needs_review: false,
    issues: [],
    suggested_capital_pct: null,
    follow_status: 'new',
    follow_note: null,
    management: null,
    parsed_at: '2026-12-24T00:00:00.000Z',
    ai_review: null,
    ...over,
  };
}

async function withModels<T>(models: AiModelConfig[], fn: () => Promise<T>): Promise<T> {
  const saved = [...AI_MODELS];
  AI_MODELS.splice(0, AI_MODELS.length, ...models);
  try {
    return await fn();
  } finally {
    AI_MODELS.splice(0, AI_MODELS.length, ...saved);
  }
}

function jsonReply(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

function verdictReply(verdict: 'take' | 'skip'): Response {
  return jsonReply({
    choices: [
      {
        message: {
          content: JSON.stringify({ verdict, confidence: 80, summary: 'Clean setup.', reasons: ['levels ok'], image_read: '' }),
        },
      },
    ],
  });
}

type FetchCall = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
    });
    return handler(url, init);
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const a: AiModelConfig = { name: 'Model A', provider: 'openai-compatible', baseUrl: 'https://a.test/v1/chat/completions', model: 'model-a', keyEnv: 'TEST_KEY_A' };
const b: AiModelConfig = { name: 'Model B', provider: 'openai-compatible', baseUrl: 'https://b.test/v1/chat/completions', model: 'model-b', keyEnv: 'TEST_KEY_B' };

describe('AI model list', () => {
  it('every line has a name, a provider and a model id', () => {
    expect(AI_MODELS.length).toBeGreaterThan(0);
    const providers = ['gemini', 'kilo', 'pollinations', 'openai-compatible'];
    for (const m of AI_MODELS) {
      expect(typeof m.name).toBe('string');
      expect(m.name.trim().length).toBeGreaterThan(0);
      expect(providers).toContain(m.provider);
      expect(typeof m.model).toBe('string');
      expect(m.model.trim().length).toBeGreaterThan(0);
      if (m.keyEnv !== undefined) expect(m.keyEnv).toMatch(/^[A-Z][A-Z0-9_]*$/);
    }
  });

  it('skips a model whose required key is missing and uses the next one', async () => {
    const { env } = makeEnv({ TEST_KEY_B: 'sk-b' });
    const calls = stubFetch(() => verdictReply('skip'));
    const review = await withModels([a, b], () => reviewSignalPost(env, signal(), { text: '#BTC long cmp', images: [] }));
    expect(review.verdict).toBe('skip');
    expect(review.provider).toBe('openai-compatible');
    expect(review.model).toBe('model-b');
    expect(calls.map((c) => c.url)).toEqual(['https://b.test/v1/chat/completions']);
    expect(calls[0].body.model).toBe('model-b');
    expect(calls[0].headers.authorization).toBe('Bearer sk-b');
  });

  it('prefers the first keyed model when its key is set', async () => {
    const { env } = makeEnv({ OPENAI_API_KEY: 'sk-openai' });
    const calls = stubFetch(() => verdictReply('take'));
    const review = await reviewSignalPost(env, signal(), { text: '#ETH long cmp\nSL 1400\nTP 1600', images: [] });
    expect(review.verdict).toBe('take');
    expect(review.provider).toBe('openai-compatible');
    expect(review.model).toBe('gpt-4.1-mini');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(calls[0].body.model).toBe('gpt-4.1-mini');

    const st = getAiStatus(env);
    expect(st.provider).toBe('openai-compatible');
    expect(st.model).toBe('gpt-4.1-mini');
    expect(st.ready).toBe(true);
    const gemini = st.models.find((m) => m.provider === 'gemini');
    expect(gemini?.status).toBe('needs_key');
    const openai = st.models.find((m) => m.name.includes('OpenAI'));
    expect(openai?.status).toBe('active');
  });

  it('skips vision-only models for text posts and tries them first when images are attached', async () => {
    const vision: AiModelConfig = { name: 'Vision', provider: 'openai-compatible', baseUrl: 'https://vision.test/chat', model: 'v-model', vision: true, visionOnly: true };
    const text: AiModelConfig = { name: 'Text', provider: 'openai-compatible', baseUrl: 'https://text.test/chat', model: 't-model' };
    const { env } = makeEnv();

    const textCalls = stubFetch(() => verdictReply('take'));
    const textReview = await withModels([vision, text], () => reviewSignalPost(env, signal(), { text: 'text only post', images: [] }));
    expect(textReview.model).toBe('t-model');
    expect(textCalls.map((c) => c.url)).toEqual(['https://text.test/chat']);
    expect(typeof textCalls[0].body.messages).toBe('object');
    const textContent = (textCalls[0].body.messages as Array<{ content: unknown }>)[0].content;
    expect(typeof textContent).toBe('string');
    vi.unstubAllGlobals();

    const imageCalls = stubFetch((url) => {
      if (url.includes('telesco.pe')) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return verdictReply('take');
    });
    const imgSig = signal({ pair: null });
    const imgReview = await withModels([vision, text], () =>
      reviewSignalPost(env, imgSig, { text: 'chart post', images: ['https://cdn4.telesco.pe/file/chart.png'] }),
    );
    expect(imgReview.model).toBe('v-model');
    expect(imgReview.images_read).toBe(1);
    const modelCalls = imageCalls.filter((c) => !c.url.includes('telesco.pe'));
    expect(modelCalls.map((c) => c.url)).toEqual(['https://vision.test/chat']);
    const content = (modelCalls[0].body.messages as Array<{ content: unknown }>)[0].content;
    expect(Array.isArray(content)).toBe(true);
    expect((content as Array<{ type: string }>).map((p) => p.type)).toEqual(['text', 'image_url']);
  });

  it('falls back to the next model when an OpenAI-compatible call fails', async () => {
    const { env } = makeEnv({ TEST_KEY_A: 'sk-a', TEST_KEY_B: 'sk-b' });
    const calls = stubFetch((url) => {
      if (url.startsWith('https://a.test')) return jsonReply({ error: { message: 'model overloaded' } }, 503);
      return verdictReply('take');
    });
    const review = await withModels([a, b], () => reviewSignalPost(env, signal(), { text: 'signal', images: [] }));
    expect(calls.map((c) => c.url)).toEqual(['https://a.test/v1/chat/completions', 'https://b.test/v1/chat/completions']);
    expect(review.verdict).toBe('take');
    expect(review.model).toBe('model-b');
    expect(review.error).toBeNull();
  });

  it('returns unavailable with every failure listed when all models fail', async () => {
    const { env } = makeEnv({ TEST_KEY_A: 'sk-a', TEST_KEY_B: 'sk-b' });
    stubFetch(() => jsonReply({ error: { message: 'down' } }, 500));
    const review = await withModels([a, b], () => reviewSignalPost(env, signal(), { text: 'signal', images: [] }));
    expect(review.verdict).toBe('unavailable');
    expect(review.error).toContain('Model A');
    expect(review.error).toContain('Model B');
    expect(review.error).toContain('down');
  });

  it('skips missing-key models without any network call and reports when no model is usable', async () => {
    const { env } = makeEnv();
    const calls = stubFetch(() => verdictReply('take'));
    const review = await withModels([a], () => reviewSignalPost(env, signal(), { text: 'signal', images: [] }));
    expect(calls).toHaveLength(0);
    expect(review.verdict).toBe('unavailable');
    expect(review.error).toContain('No AI model is configured');
  });
});

describe('getAiStatus model list', () => {
  it('marks the active model and the models that need a key', () => {
    const { env } = makeEnv();
    const st = getAiStatus(env);
    expect(st.provider).toBe('kilo');
    expect(st.model).toBe(DEFAULT_KILO_MODEL);
    expect(st.ready).toBe(true);
    expect(st.models).toHaveLength(AI_MODELS.length);
    const byStatus = (name: string) => st.models.find((m) => m.name === name)?.status;
    expect(byStatus('Gemini Flash Lite')).toBe('needs_key');
    expect(byStatus('OpenAI GPT-4.1 mini')).toBe('needs_key');
    expect(byStatus('Kilo Nemotron Vision (free)')).toBe('ready');
    expect(byStatus('Kilo Nemotron Lightning (free)')).toBe('active');
    expect(byStatus('Pollinations (free)')).toBe('ready');
    const gemini = st.models.find((m) => m.name === 'Gemini Flash Lite');
    expect(gemini?.keyEnv).toBe('GEMINI_API_KEY');
    expect(gemini?.keySet).toBe(false);
    expect(gemini?.note).toContain('GEMINI_API_KEY');
    const poll = st.models.find((m) => m.provider === 'pollinations');
    expect(poll?.keySet).toBeNull();
    expect(poll?.note).toContain('Free');
  });

  it('shows cooldown for Kilo and active for the Pollinations fallback when Kilo is rate limited', () => {
    const { env } = makeEnv();
    const st = getAiStatus(env, { kilo: 'rate_limited' });
    expect(st.provider).toBe('pollinations');
    const kilo = st.models.find((m) => m.name === 'Kilo Nemotron Lightning (free)');
    expect(kilo?.status).toBe('cooldown');
    expect(kilo?.note).toContain('Rate limited');
    const poll = st.models.find((m) => m.provider === 'pollinations');
    expect(poll?.status).toBe('active');
    const gemini = st.models.find((m) => m.provider === 'gemini');
    expect(gemini?.status).toBe('needs_key');
  });

  it('marks Gemini active when its key is set and a keyed Kilo model as keySet when KILO_API_KEY is set', () => {
    const g = getAiStatus({ GEMINI_API_KEY: 'k' } as Env);
    expect(g.provider).toBe('gemini');
    expect(g.models.find((m) => m.provider === 'gemini')?.status).toBe('active');
    expect(g.models.find((m) => m.name === 'Kilo Nemotron Lightning (free)')?.status).toBe('ready');

    const k = getAiStatus({ KILO_API_KEY: 'k' } as Env);
    const kilo = k.models.find((m) => m.name === 'Kilo Nemotron Lightning (free)');
    expect(kilo?.status).toBe('active');
    expect(kilo?.keySet).toBe(true);
  });

  it('modelEnv overrides the model id and off disables that entry', () => {
    const off = { KILO_VISION_MODEL: 'off' } as Env;
    const st = getAiStatus(off);
    const vision = st.models.find((m) => m.name === 'Kilo Nemotron Vision (free)');
    expect(vision?.model).toBe('');
    expect(vision?.status).toBe('disabled');
    expect(st.models.find((m) => m.name === 'Kilo Nemotron Lightning (free)')?.status).toBe('active');

    const custom = { GEMINI_API_KEY: 'k', GEMINI_MODEL: 'gemini-custom' } as Env;
    expect(getAiStatus(custom).model).toBe('gemini-custom');
    const spec = AI_MODELS.find((m) => m.provider === 'gemini') as AiModelConfig;
    expect(modelIdFor(custom, spec)).toBe('gemini-custom');
    expect(modelUsable(custom, spec)).toBe(true);
    expect(modelUsable({} as Env, spec)).toBe(false);
  });
});

describe('custom AI models (any OpenAI-compatible endpoint, including local)', () => {
  it('normalizes model input and adds /chat/completions to a base URL', () => {
    const local = normalizeCustomModel({ name: 'Ollama local', baseUrl: 'http://localhost:11434/v1', model: ' llama3.1 ' });
    expect(local).toEqual({
      name: 'Ollama local',
      provider: 'openai-compatible',
      baseUrl: 'http://localhost:11434/v1/chat/completions',
      model: 'llama3.1',
      vision: false,
      custom: true,
    });
    expect(normalizeCustomModel({ name: 'Full', baseUrl: 'https://api.example.com/v1/chat/completions', model: 'm' }).baseUrl).toBe('https://api.example.com/v1/chat/completions');
    expect(normalizeCustomModel({ name: 'Bare', baseUrl: 'localhost:11434/v1', model: 'm' }).baseUrl).toBe('http://localhost:11434/v1/chat/completions');
    expect(normalizeCustomModel({ name: 'Keyed', baseUrl: 'https://x.test/v1', model: 'm', keyEnv: 'my_model_api_key', vision: true })).toMatchObject({ keyEnv: 'MY_MODEL_API_KEY', vision: true });
    // Desk secrets can never be used as a model key env name.
    for (const bad of ['OWNER_TOKEN', 'KRAKEN_API_SECRET', 'KRAKEN_API_KEY', 'CRON_KEY', 'MY_SECRET', 'MY_TOKEN']) {
      expect(() => normalizeCustomModel({ name: 'X', baseUrl: 'https://x.test/v1', model: 'm', keyEnv: bad })).toThrow(/Key env/);
    }

    expect(() => normalizeCustomModel({ name: '', baseUrl: 'http://localhost:11434/v1', model: 'm' })).toThrow(/name/);
    expect(() => normalizeCustomModel({ name: 'X', baseUrl: 'ftp://x.test', model: 'm' })).toThrow(/Base URL/);
    expect(() => normalizeCustomModel({ name: 'X', baseUrl: 'http://localhost:11434/v1', model: '' })).toThrow(/Model id/);
    expect(() => normalizeCustomModel({ name: 'X', baseUrl: 'http://localhost:11434/v1', model: 'm', keyEnv: 'bad-key' })).toThrow(/Key env/);
  });

  it('stores custom models, tries them before built-in models and shows them first in the status list', async () => {
    const { env, meta } = makeEnv();
    expect(await loadCustomModels(env)).toEqual([]);
    await addCustomModel(env, { name: 'Local Llama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' });
    await addCustomModel(env, { name: 'Second', baseUrl: 'https://second.test/v1', model: 'second-model', keyEnv: 'SECOND_KEY' });
    expect(JSON.parse(meta['ai_models:custom'])).toHaveLength(2);
    expect((await loadCustomModels(env)).map((m) => m.name)).toEqual(['Second', 'Local Llama']);

    const st = getAiStatus(env, {}, await loadCustomModels(env));
    expect(st.ready).toBe(true);
    expect(st.models[0].name).toBe('Second');
    expect(st.models[0].status).toBe('needs_key');
    expect(st.models[1].name).toBe('Local Llama');
    expect(st.models[1].status).toBe('active');
    expect(st.models[1].custom).toBe(true);
    expect(st.models[2].name).toBe(AI_MODELS[0].name);
    expect(st.model).toBe('llama3.1');

    // Remove the keyed one: the local model becomes active.
    await removeCustomModel(env, 'second');
    const st2 = getAiStatus(env, {}, await loadCustomModels(env));
    expect(st2.ready).toBe(true);
    expect(st2.model).toBe('llama3.1');
    expect(st2.provider).toBe('openai-compatible');
    expect(st2.models[0].status).toBe('active');
    expect(st2.note).toContain('Local Llama');

    await expect(addCustomModel(env, { name: 'Bad', baseUrl: 'ftp://x', model: 'm' })).rejects.toThrow(/Base URL/);
    await removeCustomModel(env, 'Local Llama');
    expect(await loadCustomModels(env)).toEqual([]);
  });

  it('calls a local model first with no Authorization header and uses the next model on a bad reply', async () => {
    const { env } = makeEnv({ OPENAI_API_KEY: 'sk-openai' });
    await addCustomModel(env, { name: 'Local Llama', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' });
    const calls = stubFetch((url) => {
      if (url.startsWith('http://localhost:11434')) return verdictReply('take');
      return verdictReply('skip');
    });
    const review = await reviewSignalPost(env, signal(), { text: '#BTC long cmp', images: [] });
    expect(review.verdict).toBe('take');
    expect(review.model).toBe('llama3.1');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://localhost:11434/v1/chat/completions');
    expect(calls[0].headers.authorization).toBeUndefined();

    // Plain text completion (AI trade call) uses the custom model first too.
    vi.unstubAllGlobals();
    const textCalls = stubFetch(() => jsonReply({ choices: [{ message: { content: 'plain reply' } }] }));
    const text = await completeWithAi(env, 'hello');
    expect(text).toMatchObject({ ok: true, text: 'plain reply', provider: 'openai-compatible', model: 'llama3.1' });
    expect(textCalls.map((c) => c.url)).toEqual(['http://localhost:11434/v1/chat/completions']);

    // A custom model with a key env name is skipped cleanly when that secret is missing; the local model answers instead.
    vi.unstubAllGlobals();
    await addCustomModel(env, { name: 'Hosted', baseUrl: 'https://hosted.test/v1', model: 'hosted-m', keyEnv: 'HOSTED_MISSING_KEY' });
    const hostedCalls = stubFetch(() => verdictReply('take'));
    const r2 = await reviewSignalPost(env, signal(), { text: 'signal', images: [] });
    expect(r2.model).toBe('llama3.1');
    expect(hostedCalls.map((c) => c.url)).toEqual(['http://localhost:11434/v1/chat/completions']);
    const st = getAiStatus(env, {}, await loadCustomModels(env));
    expect(st.models[0]).toMatchObject({ name: 'Hosted', status: 'needs_key' });
    expect(st.models[0].note).toContain('HOSTED_MISSING_KEY');
  });
});
