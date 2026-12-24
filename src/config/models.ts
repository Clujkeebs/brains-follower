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
