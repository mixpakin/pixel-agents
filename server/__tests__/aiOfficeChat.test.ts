import { describe, expect, it } from 'vitest';

import { parseIdeas } from '../src/aiOffice/chat.js';
import { stripThinking } from '../src/aiOffice/llm.js';

describe('AI Office chat', () => {
  it('reads ideas from JSON wrapped in prose', () => {
    const ideas = parseIdeas('Här: {"ideas":[{"title":"A","detail":"x"},{"title":"B"}]} klart', 5);
    expect(ideas).toEqual([
      { title: 'A', detail: 'x' },
      { title: 'B', detail: '' },
    ]);
  });

  it('caps the ideas and falls back to list lines', () => {
    expect(parseIdeas('1. Första idén\n2. Andra idén\n3. Tredje idén', 2)).toHaveLength(2);
  });

  it("drops a reasoning model's thinking", () => {
    expect(stripThinking('<think>lång tanke</think>Hej VD!')).toBe('Hej VD!');
  });
});

describe('AI Office API keys and errors', () => {
  it('cleans what pasting brings along', async () => {
    const { cleanApiKey } = await import('../src/aiOffice/llm.js');
    expect(cleanApiKey(' "Bearer AIzaSy ABC\n" ')).toBe('AIzaSyABC');
  });

  it('names a key that is wrong for its service', async () => {
    const { apiKeyProblem } = await import('../src/aiOffice/llm.js');
    const gemini = 'https://generativelanguage.googleapis.com/v1beta/openai';
    expect(apiKeyProblem(gemini, 'nvapi-x')).toMatch(/NVIDIA-nyckel/);
    expect(apiKeyProblem(gemini, 'AIzaX')).toBeUndefined();
    expect(apiKeyProblem(gemini, 'AQ.other-format')).toBeUndefined();
  });

  it("reads Gemini's list-shaped error body", async () => {
    const { errorDetail } = await import('../src/aiOffice/llm.js');
    expect(errorDetail('[{"error":{"code":503,"message":"high demand"}}]')).toBe('high demand');
  });
});
