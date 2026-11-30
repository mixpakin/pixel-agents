/**
 * One client for every chat employee: the OpenAI-compatible
 * /chat/completions API that NVIDIA NIM, Google Gemini, DeepSeek, OpenRouter
 * and most others speak. Node's own fetch, no SDK.
 */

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
    defaultModel: 'gemini-2.5-flash',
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
}

/** Longest a single reply may take before it is abandoned. */
const LLM_TIMEOUT_MS = 90_000;

/** Reasoning models prepend their thinking: the office shows only the answer. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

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
  if (/generativelanguage\.googleapis\.com/i.test(baseUrl) && !/^AIza/.test(key)) {
    return key.startsWith('nvapi-')
      ? 'Det här är en NVIDIA-nyckel. Gemini behöver en nyckel från aistudio.google.com/apikey (börjar med "AIza").'
      : 'Fel sorts nyckel för Gemini: en AI Studio-nyckel börjar med "AIza" (aistudio.google.com/apikey).';
  }
  if (/integrate\.api\.nvidia\.com/i.test(baseUrl) && !key.startsWith('nvapi-')) {
    return 'Fel sorts nyckel för NVIDIA: en NVIDIA-nyckel börjar med "nvapi-" (build.nvidia.com).';
  }
  return undefined;
}

export async function chatCompletion(
  target: LlmTarget,
  messages: ChatMessage[],
  options: { maxTokens?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const apiKey = cleanApiKey(target.apiKey);
  const problem = apiKeyProblem(target.baseUrl, apiKey);
  if (problem) throw new Error(problem);
  const timeout = AbortSignal.timeout(LLM_TIMEOUT_MS);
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
      max_tokens: options.maxTokens ?? 600,
      temperature: 0.8,
    }),
    signal,
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const err = JSON.parse(text) as { error?: { message?: string } | string; detail?: string };
      detail =
        (typeof err.error === 'string' ? err.error : err.error?.message) ?? err.detail ?? detail;
    } catch {
      /* keep the raw text */
    }
    throw new Error(`${res.status}: ${detail}`);
  }
  const data = JSON.parse(text) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  const content = data.choices?.[0]?.message?.content ?? '';
  return stripThinking(content);
}
