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
