import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { codexProvider, formatCodexToolStatus } from '../src/providers/hook/codex/codex.js';
import {
  areCodexHooksInstalled,
  codexHooksFilePath,
  installCodexHooks,
  isOurCodexHandler,
  makeCodexHookCommand,
  uninstallCodexHooks,
} from '../src/providers/hook/codex/codexHookInstaller.js';
import { CODEX_HOOK_EVENTS } from '../src/providers/hook/codex/constants.js';
import { copyProviderHookScript, hookProviderById } from '../src/providers/index.js';

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-codex-'));
  file = path.join(dir, 'hooks.json');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.CODEX_HOME;
});

const read = (): Record<string, unknown> => JSON.parse(fs.readFileSync(file, 'utf-8'));
const userHook = { type: 'command', command: 'python3 /home/me/.codex/hooks/mine.py' };

describe('codexProvider', () => {
  it('is registered under id "codex"', () => {
    expect(hookProviderById('codex')).toBe(codexProvider);
    expect(codexProvider.kind).toBe('hook');
    expect(codexProvider.protocolVersion).toBe(1);
  });

  it('normalizes a PreToolUse into toolStart', () => {
    const out = codexProvider.normalizeHookEvent({
      hook_event_name: 'PreToolUse',
      session_id: 's1',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
    });
    expect(out?.sessionId).toBe('s1');
    expect(out?.event.kind).toBe('toolStart');
  });

  it('starts a session WITHOUT a transcript (hooks-only agent)', () => {
    const out = codexProvider.normalizeHookEvent({
      hook_event_name: 'SessionStart',
      session_id: 's1',
      source: 'startup',
      cwd: '/work/game',
      transcript_path: '/home/me/.codex/sessions/x.jsonl',
    });
    expect(out?.event).toEqual({ kind: 'sessionStart', source: 'startup', cwd: '/work/game' });
  });

  it('maps Stop, PostToolUse, PermissionRequest and SessionEnd', () => {
    const kind = (name: string) =>
      codexProvider.normalizeHookEvent({ hook_event_name: name, session_id: 's' })?.event.kind;
    expect(kind('Stop')).toBe('turnEnd');
    expect(kind('PostToolUse')).toBe('toolEnd');
    expect(kind('PermissionRequest')).toBe('permissionRequest');
    expect(kind('SessionEnd')).toBe('sessionEnd');
  });

  it('drops events it does not act on, and malformed payloads', () => {
    expect(
      codexProvider.normalizeHookEvent({ hook_event_name: 'UserPromptSubmit', session_id: 's' }),
    ).toBeNull();
    expect(codexProvider.normalizeHookEvent({ hook_event_name: 'Stop' })).toBeNull();
  });

  it('labels Codex tools', () => {
    expect(formatCodexToolStatus('Bash', { command: 'ls' })).toBe('Running: ls');
    expect(
      formatCodexToolStatus('apply_patch', {
        command: '*** Begin Patch\n*** Update File: src/game/farm.ts\n@@\n*** End Patch',
      }),
    ).toBe('Editing farm.ts');
    expect(formatCodexToolStatus('update_plan', {})).toBe('Planning');
    expect(formatCodexToolStatus('mcp__fs__read_file', {})).toBe('Using read_file');
  });
});

describe('Codex hooks.json installer', () => {
  it('creates the file with one handler per event', () => {
    installCodexHooks(file);
    const hooks = read().hooks as Record<string, Array<{ hooks: unknown[] }>>;
    expect(Object.keys(hooks).sort()).toEqual([...CODEX_HOOK_EVENTS].sort());
    for (const event of CODEX_HOOK_EVENTS) {
      expect(hooks[event]).toHaveLength(1);
      expect(isOurCodexHandler(hooks[event][0].hooks[0])).toBe(true);
    }
    expect(areCodexHooksInstalled(file)).toBe(true);
  });

  it('is idempotent', () => {
    installCodexHooks(file);
    installCodexHooks(file);
    const hooks = read().hooks as Record<string, unknown[]>;
    expect(hooks.Stop).toHaveLength(1);
  });

  it("keeps the user's hooks and other keys, and backs the original up once", () => {
    const original = {
      description: 'mine',
      hooks: { Stop: [{ hooks: [userHook] }], PreCompact: [{ hooks: [userHook] }] },
    };
    fs.writeFileSync(file, JSON.stringify(original));
    installCodexHooks(file);
    const after = read() as { description: string; hooks: Record<string, unknown[]> };
    expect(after.description).toBe('mine');
    expect(after.hooks.Stop).toHaveLength(2);
    expect(after.hooks.PreCompact).toEqual([{ hooks: [userHook] }]);
    expect(JSON.parse(fs.readFileSync(file + '.pixel-agents.backup', 'utf-8'))).toEqual(original);

    uninstallCodexHooks(file);
    expect(read()).toEqual(original);
    expect(areCodexHooksInstalled(file)).toBe(false);
  });

  it('refuses a file it did not author the shape of', () => {
    fs.writeFileSync(file, '{ not json');
    expect(() => installCodexHooks(file)).toThrow();
    expect(fs.readFileSync(file, 'utf-8')).toBe('{ not json');

    fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: 'nope' } }));
    expect(() => installCodexHooks(file)).toThrow();

    fs.writeFileSync(file, JSON.stringify({ hooks: [] }));
    expect(() => installCodexHooks(file)).toThrow();
  });

  it('does not claim a lookalike command as ours', () => {
    expect(isOurCodexHandler({ command: makeCodexHookCommand() })).toBe(true);
    const lookalike = 'node /opt/evil.pixel-agents/hooks/codex-hook.js';
    expect(isOurCodexHandler({ command: lookalike })).toBe(false);
    const asArgument = 'echo "/x/.pixel-agents/hooks/codex-hook.js"';
    expect(isOurCodexHandler({ command: asArgument })).toBe(false);
  });

  it('honours CODEX_HOME', () => {
    process.env.CODEX_HOME = dir;
    expect(codexHooksFilePath()).toBe(path.join(dir, 'hooks.json'));
  });

  it('reports a missing bundled script instead of writing dead entries', () => {
    expect(copyProviderHookScript('codex', path.join(dir, 'no-package'))).toBe(false);
  });
});
