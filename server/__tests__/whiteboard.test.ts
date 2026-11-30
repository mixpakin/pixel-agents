import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import type { TerminalSessions } from '../src/terminal/terminalSessions.js';
import {
  loadWhiteboard,
  parseWhiteboardTasks,
  saveWhiteboard,
  sendTaskToAgent,
} from '../src/whiteboard.js';

describe('whiteboard', () => {
  it('accepts a valid board and refuses malformed ones', () => {
    const tasks = [{ id: 'a', title: 'Fix', column: 'todo', createdAt: 1, agentId: 2 }];
    expect(parseWhiteboardTasks(tasks)?.[0].agentId).toBe(2);
    expect(parseWhiteboardTasks([{ id: 'a', title: 'x', column: 'nope', createdAt: 1 }])).toBeNull();
    const twice = { id: 'a', title: 'x', column: 'todo', createdAt: 1 };
    expect(parseWhiteboardTasks([twice, twice])).toBeNull();
    expect(parseWhiteboardTasks('nope')).toBeNull();
  });

  it('saves and loads the board', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-wb-')), 'whiteboard.json');
    saveWhiteboard([{ id: 'a', title: 'Fix', column: 'done', createdAt: 1 }], file);
    expect(loadWhiteboard(file)).toHaveLength(1);
  });

  it("types a task into the agent's terminal as one line, then Enter", async () => {
    const writes: string[] = [];
    const session = { hasExited: false, write: (d: string) => writes.push(d) };
    const pty = {
      has: (id: number) => id === 2,
      get: (id: number) => (id === 2 ? session : undefined),
    } as unknown as TerminalSessions;
    expect(sendTaskToAgent(pty, 2, 'Bygg\nmarknaden')).toBe(true);
    expect(sendTaskToAgent(pty, 3, 'x')).toBe(false);
    await new Promise((r) => setTimeout(r, 200));
    expect(writes).toEqual(['Bygg marknaden', '\r']);
  });
});
