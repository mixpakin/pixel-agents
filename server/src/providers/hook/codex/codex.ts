/**
 * The Codex provider (OpenAI Codex CLI), hooks only.
 *
 * Codex's hooks speak almost the same JSON as Claude Code's (`session_id`,
 * `hook_event_name`, `tool_name`, `tool_input`, `cwd`), so normalization is
 * close to the Claude provider's. Two deliberate differences:
 *
 * - No transcript. Codex documents its transcript format as unstable, so the
 *   provider never hands `transcript_path` on: a Codex session becomes a
 *   hooks-only agent (all state from hooks, nothing parsed from disk).
 * - No sub-agents or teams yet. SubagentStart/Stop are not installed; a
 *   `spawn_agent` call shows on the character as a status line only.
 */

import * as path from 'path';

import type { AgentEvent, HookProvider } from '../../../../../core/src/provider.js';
import { BASH_COMMAND_DISPLAY_MAX_LENGTH } from '../../../constants.js';
import {
  areCodexHooksInstalled,
  codexHooksFilePath,
  installCodexHooks,
  uninstallCodexHooks,
} from './codexHookInstaller.js';
import { CODEX_APPLY_PATCH_TOOL, CODEX_HOOK_EVENTS, CODEX_SPAWN_AGENT_TOOL } from './constants.js';

/** Files named in an apply_patch command (`*** Update File: src/a.ts`). */
function patchedFiles(command: unknown): string[] {
  if (typeof command !== 'string') return [];
  const files: string[] = [];
  const re = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) files.push(path.basename(m[1].trim()));
  return files;
}

export function formatCodexToolStatus(toolName: string, input?: unknown): string {
  const inp = (input ?? {}) as Record<string, unknown>;
  switch (toolName) {
    case 'Bash':
    case 'exec_command': {
      const raw = inp.command;
      const cmd = Array.isArray(raw) ? raw.join(' ') : typeof raw === 'string' ? raw : '';
      return `Running: ${cmd.length > BASH_COMMAND_DISPLAY_MAX_LENGTH ? cmd.slice(0, BASH_COMMAND_DISPLAY_MAX_LENGTH) + '…' : cmd}`;
    }
    case CODEX_APPLY_PATCH_TOOL: {
      const files = patchedFiles(inp.command);
      if (files.length === 1) return `Editing ${files[0]}`;
      if (files.length > 1) return `Editing ${files.length} files`;
      return 'Editing files';
    }
    case 'update_plan':
      return 'Planning';
    case CODEX_SPAWN_AGENT_TOOL:
    case 'Agent':
      return 'Running subtask';
    default:
      if (toolName.startsWith('mcp__')) {
        const parts = toolName.split('__');
        return `Using ${parts[parts.length - 1] || toolName}`;
      }
      return `Using ${toolName}`;
  }
}

function normalizeHookEvent(
  raw: Record<string, unknown>,
): { sessionId: string; event: AgentEvent } | null {
  const eventName = raw.hook_event_name;
  const sessionId = raw.session_id;
  if (typeof eventName !== 'string' || typeof sessionId !== 'string') return null;

  switch (eventName) {
    case 'PreToolUse': {
      const toolName = typeof raw.tool_name === 'string' ? raw.tool_name : '';
      const toolInput =
        typeof raw.tool_input === 'object' && raw.tool_input !== null
          ? (raw.tool_input as Record<string, unknown>)
          : {};
      return {
        sessionId,
        event: { kind: 'toolStart', toolId: `hook-${Date.now()}`, toolName, input: toolInput },
      };
    }
    case 'PostToolUse':
      return { sessionId, event: { kind: 'toolEnd', toolId: 'current' } };
    case 'Stop':
      return { sessionId, event: { kind: 'turnEnd' } };
    case 'PermissionRequest':
      return { sessionId, event: { kind: 'permissionRequest' } };
    case 'SessionStart':
      return {
        sessionId,
        event: {
          kind: 'sessionStart',
          source: typeof raw.source === 'string' ? raw.source : undefined,
          // Deliberately no transcriptPath: see the file comment.
          cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined,
        },
      };
    case 'SessionEnd':
      return {
        sessionId,
        event: {
          kind: 'sessionEnd',
          reason: typeof raw.reason === 'string' ? raw.reason : undefined,
        },
      };
    default:
      return null;
  }
}

const CONSENT_HEADLINE = 'Show Codex (GPT) in the office?';

function consentDisclosure(): { headline: string; disclosure: string } {
  const file = codexHooksFilePath();
  return {
    headline: CONSENT_HEADLINE,
    disclosure:
      `Pixel Agents adds one hook command to ${file} for ${CODEX_HOOK_EVENTS.length} events ` +
      `(${CODEX_HOOK_EVENTS.join(', ')}). Your other hooks are kept, and the original file is backed up once.\n\n` +
      'Each event sends the session id, working folder, tool name and tool input to this ' +
      'Pixel Agents server on your own computer (127.0.0.1). Nothing leaves your machine.\n\n' +
      'Codex asks you to trust new hooks once: open /hooks in Codex and trust the Pixel Agents hook.\n\n' +
      'Undo: turn the hooks off in Settings, which removes only our entries.',
  };
}

export const codexProvider: HookProvider = {
  kind: 'hook',
  id: 'codex',
  displayName: 'Codex',
  protocolVersion: 1,

  normalizeHookEvent,

  installHooks: async () => {
    installCodexHooks();
  },
  uninstallHooks: async () => {
    uninstallCodexHooks();
  },
  areHooksInstalled: () => Promise.resolve(areCodexHooksInstalled()),
  consentDisclosure,

  formatToolStatus: formatCodexToolStatus,
  permissionExemptTools: new Set(['update_plan', CODEX_SPAWN_AGENT_TOOL]),
  subagentToolNames: new Set<string>(),
  readingTools: new Set<string>(),
};
