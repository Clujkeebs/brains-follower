// AI models, in priority order. Used for the research review, the trade call (lock in + re-check) and the fill rescue.
// Add a better model with ONE line:
//   { name: '...', provider: '...', model: '...', keyEnv: '...' }
//
// Fields:
//   name      Display name (shown in the dashboard).
//   provider  'gemini' | 'kilo' | 'pollinations' | 'openai-compatible'
//               - 'openai-compatible' works with any OpenAI-style /chat/completions API (set baseUrl).
//   model     Model id sent to the provider.
//   keyEnv    Optional env var name that holds the API key (e.g. 'OPENAI_API_KEY').
//             If it is missing and keyOptional is not true, the model is skipped cleanly.
//   keyOptional  true = works without a key (free anonymous tier); a key only raises limits.
//   baseUrl   Endpoint for 'openai-compatible' models.
//   vision    true = the model can read attached Telegram images.
//   visionOnly true = only used when the post has images (a paired text model handles text).
//   modelEnv  Optional env var that can override `model` without editing this file.
//   keyUrl    Where to get a key (shown in Settings; optional).
//   enabled   false = keep the line but skip it.

export type ModelProvider = 'gemini' | 'kilo' | 'pollinations' | 'openai-compatible';

export interface AiModelConfig {
  name: string;
  provider: ModelProvider;
  model: string;
  keyEnv?: string;
  keyOptional?: boolean;
  baseUrl?: string;
  vision?: boolean;
  visionOnly?: boolean;
  modelEnv?: string;
  keyUrl?: string;
  enabled?: boolean;
  /** true = added in the dashboard (Settings → AI models) and stored in the database. */
  custom?: boolean;
  /** Runtime-only decrypted key of a person's own AI key (Settings → My keys). Never stored on the spec. */
  apiKey?: string;
}

export interface CustomModelInput {
  name?: unknown;
  baseUrl?: unknown;
  model?: unknown;
  keyEnv?: unknown;
  vision?: unknown;
}

/** True for a safe API-key env name. Never allows a desk secret (Kraken keys, dashboard password, cron key, ...). */
export function isSafeKeyEnvName(keyEnv: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,63}_(KEY|API_KEY)$/.test(keyEnv) && !/^(CRON_KEY|KRAKEN_.*|.*_(SECRET|PASSWORD|TOKEN))$/.test(keyEnv);
}

/**
 * Normalize an OpenAI-compatible endpoint URL. Accepts http://host:port/v1, .../v1/,
 * .../chat/completions or a full URL. Local addresses are allowed. Returns null when invalid.
 */
export function normalizeBaseUrl(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  let path = u.pathname.replace(/\/+$/, '');
  if (!/\/chat\/completions$/i.test(path)) path = `${path}/chat/completions`;
  u.pathname = path;
  u.hash = '';
  return u.toString();
}

/** Validate and normalize one custom AI model from the dashboard. Throws Error with a clear message. */
export function normalizeCustomModel(input: CustomModelInput): AiModelConfig {
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 60) : '';
  if (!name) throw new Error('Model name is required');
  const baseUrl = normalizeBaseUrl(typeof input.baseUrl === 'string' ? input.baseUrl : '');
  if (!baseUrl) throw new Error('Base URL must be an http:// or https:// address, e.g. http://localhost:11434/v1');
  const model = typeof input.model === 'string' ? input.model.trim().slice(0, 120) : '';
  if (!model) throw new Error('Model id is required, e.g. llama3.1 or gpt-4.1-mini');
  let keyEnv: string | undefined;
  if (typeof input.keyEnv === 'string' && input.keyEnv.trim()) {
    keyEnv = input.keyEnv.trim().toUpperCase();
    // Only model keys, never desk secrets (Kraken keys, dashboard password, cron key, ...).
    if (!isSafeKeyEnvName(keyEnv)) throw new Error('Key env name must end in _KEY or _API_KEY and must not be a desk secret, e.g. MY_MODEL_API_KEY');
  }
  // No keyEnv = keyless (typical local server). With a keyEnv, that secret must be set or the model is skipped.
  return { name, provider: 'openai-compatible', baseUrl, model, ...(keyEnv ? { keyEnv } : {}), vision: input.vision === true, custom: true };
}

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_KILO_MODEL = 'nvidia/nemotron-3.5-lightning:free';
export const DEFAULT_KILO_VISION_MODEL = 'nvidia/nemotron-3.5-super-vl:free';

export const AI_MODELS: AiModelConfig[] = [
  { name: 'Gemini Flash Lite', provider: 'gemini', model: DEFAULT_GEMINI_MODEL, keyEnv: 'GEMINI_API_KEY', vision: true, modelEnv: 'GEMINI_MODEL', keyUrl: 'https://aistudio.google.com/app/apikey' },
  { name: 'OpenAI GPT-4.1 mini', provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4.1-mini', keyEnv: 'OPENAI_API_KEY', vision: true, keyUrl: 'https://platform.openai.com/api-keys' },
  { name: 'Kilo Nemotron Vision (free)', provider: 'kilo', model: DEFAULT_KILO_VISION_MODEL, keyEnv: 'KILO_API_KEY', keyOptional: true, vision: true, visionOnly: true, modelEnv: 'KILO_VISION_MODEL', keyUrl: 'https://app.kilo.ai/profile' },
  { name: 'Kilo Nemotron Lightning (free)', provider: 'kilo', model: DEFAULT_KILO_MODEL, keyEnv: 'KILO_API_KEY', keyOptional: true, modelEnv: 'KILO_MODEL', keyUrl: 'https://app.kilo.ai/profile' },
  { name: 'Pollinations (free)', provider: 'pollinations', model: 'openai-fast', keyOptional: true },
];
