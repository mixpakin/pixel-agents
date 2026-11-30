/**
 * One client for every chat employee: the OpenAI-compatible
 * /chat/completions API that NVIDIA NIM, Google Gemini, DeepSeek, OpenRouter
 * and most others speak. Node's own fetch, no SDK.
 */

import { recordCall, recordLimitHit } from './usage.js';

export interface LlmService {
  id: string;
  label: string;
  baseUrl: string;
  /** A sensible first model; the user can type another. */
  defaultModel: string;
  /** Where to get a key. */
  keyUrl: string;
}

export const LLM_SERVICES: readonly LlmService[] = [
  {
    id: 'nvidia',
    label: 'NVIDIA NIM (gratis)',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    defaultModel: 'nvidia/nemotron-3-ultra-550b-a55b',
    keyUrl: 'https://build.nvidia.com',
  },
  {
    id: 'gemini',
    label: 'Google Gemini (AI Studio, gratis)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-3.8-flash',
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'deepseek/deepseek-chat',
    keyUrl: 'https://openrouter.ai/keys',
  },
  {
    id: 'openai',
    label: 'OpenAI (GPT)',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
];

/**
 * The model id as the service's API wants it. Tools like LiteLLM (and fcc)
 * write NVIDIA models as `nvidia_nim/<vendor>/<model>`; the NIM API itself
 * wants `<vendor>/<model>`.
 */
export function normalizeModelId(model: string): string {
  return model.trim().replace(/^nvidia_nim\//i, '');
}

export function serviceById(id: string): LlmService | undefined {
  return LLM_SERVICES.find((s) => s.id === id);
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmTarget {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** How the office counts this key's calls (usage.ts); omitted = not counted. */
  usagePeriod?: 'day' | 'total';
}

/** Longest a single reply may take before it is abandoned. */
const LLM_TIMEOUT_MS = 90_000;

/** Reasoning models prepend their thinking: the office shows only the answer. */
export function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '') // thinking cut off before it closed
    .trim();
}

/** Reasoning models spend tokens thinking before they answer: never ask for fewer. */
const MIN_REPLY_TOKENS = 2048;
const isGoogle = (baseUrl: string) => /generativelanguage\.googleapis\.com/i.test(baseUrl);

/**
 * The key as typed into the hire form, cleaned of what pasting tends to bring
 * along: spaces and line breaks, surrounding quotes, a leading "Bearer ".
 */
export function cleanApiKey(key: string): string {
  return key
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/^bearer\s+/i, '')
    .replace(/\s+/g, '');
}

/**
 * A key that can't be right for this service, said plainly before Google
 * answers with "Invalid unsecured/JWS/JWE header" (it reads any bearer that
 * isn't an API key as a login token).
 */
export function apiKeyProblem(baseUrl: string, key: string): string | undefined {
  if (!key) return 'API-nyckel saknas.';
  // Only a key that is plainly another service's: Google issues keys in more
  // than one format, so anything else goes through and the service answers.
  if (/generativelanguage\.googleapis\.com/i.test(baseUrl) && key.startsWith('nvapi-')) {
    return 'Det här är en NVIDIA-nyckel. Gemini behöver en nyckel från aistudio.google.com/apikey.';
  }
  if (/integrate\.api\.nvidia\.com/i.test(baseUrl) && key.startsWith('AIza')) {
    return 'Det här är en Google-nyckel. NVIDIA behöver en nyckel från build.nvidia.com (börjar med "nvapi-").';
  }
  return undefined;
}

/** Statuses that mean "busy right now, try again" rather than a real error. */
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
/** Waits before each retry of a busy answer. */
const RETRY_DELAYS_MS = [2000, 5000];

/** The message inside an error body: `{error:{message}}`, `{error}`, `{detail}`, or a list of those (Gemini). */
export function errorDetail(text: string): string {
  try {
    let err = JSON.parse(text) as unknown;
    if (Array.isArray(err)) err = err[0];
    const e = (err ?? {}) as { error?: { message?: string } | string; detail?: string; message?: string };
    const msg = (typeof e.error === 'string' ? e.error : e.error?.message) ?? e.detail ?? e.message;
    if (typeof msg === 'string' && msg) return msg.slice(0, 300);
  } catch {
    /* not JSON */
  }
  return text.slice(0, 300);
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}

export async function chatCompletion(
  target: LlmTarget,
  messages: ChatMessage[],
  options: { maxTokens?: number; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const reply = await chatCompletionOnce(target, messages, options);
      if (target.usagePeriod) recordCall(target.baseUrl, cleanApiKey(target.apiKey), target.usagePeriod);
      return reply;
    } catch (err) {
      const status = (err as { status?: number }).status;
      const delay = RETRY_DELAYS_MS[attempt];
      if ((err as Error)?.name === 'TimeoutError') {
        throw new Error(`svarade inte inom ${(options.timeoutMs ?? LLM_TIMEOUT_MS) / 1000} sekunder – tjänsten är överbelastad eller modellen för långsam; prova en snabbare modell (Byt modell)`);
      }
      if (status === undefined || !RETRY_STATUSES.has(status) || delay === undefined) {
        if (status === 429 && target.usagePeriod) {
          recordLimitHit(target.baseUrl, cleanApiKey(target.apiKey), target.usagePeriod, String(err));
        }
        throw err;
      }
      await wait(delay, options.signal ?? AbortSignal.timeout(delay + 1000));
    }
  }
}

/** One request; Gemini thinks less when asked (and is asked again without it if it refuses). */
async function chatCompletionOnce(
  target: LlmTarget,
  messages: ChatMessage[],
  options: { maxTokens?: number; signal?: AbortSignal; timeoutMs?: number },
): Promise<string> {
  if (!isGoogle(target.baseUrl)) return request(target, messages, options, {});
  try {
    return await request(target, messages, options, { reasoning_effort: 'low' });
  } catch (err) {
    if ((err as { status?: number }).status !== 400 || !/reasoning/i.test(String(err))) throw err;
    return request(target, messages, options, {});
  }
}

async function request(
  target: LlmTarget,
  messages: ChatMessage[],
  options: { maxTokens?: number; signal?: AbortSignal; timeoutMs?: number },
  extra: Record<string, unknown>,
): Promise<string> {
  const apiKey = cleanApiKey(target.apiKey);
  const problem = apiKeyProblem(target.baseUrl, apiKey);
  if (problem) throw new Error(problem);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? LLM_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const url = `${target.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: normalizeModelId(target.model),
      messages,
      max_tokens: Math.max(options.maxTokens ?? 600, MIN_REPLY_TOKENS),
      temperature: 0.8,
      ...extra,
    }),
    signal,
  });
  const text = await res.text();
  if (!res.ok) {
    const detail = errorDetail(text);
    const friendly =
      res.status === 503 || res.status === 429
        ? `upptagen just nu (${res.status}) – försök igen om en stund. ${detail}`
        : `${res.status}: ${detail}`;
    throw Object.assign(new Error(friendly), { status: res.status });
  }
  const data = JSON.parse(text) as {
    choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
  };
  const choice = data.choices?.[0];
  const reply = stripThinking(choice?.message?.content ?? '');
  if (!reply) {
    throw new Error(
      choice?.finish_reason === 'length'
        ? 'tänkte så länge att svaret inte fick plats – försök igen eller byt till en snabbare modell'
        : 'gav ett tomt svar',
    );
  }
  return reply;
}
