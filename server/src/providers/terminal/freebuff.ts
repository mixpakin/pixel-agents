/**
 * Freebuff (the free Codebuff CLI) as an office agent.
 *
 * Freebuff has no hooks and no transcript, so the office learns what it is
 * doing from its terminal alone: the launcher (terminal/cliAgentLauncher.ts)
 * watches the output stream and turns "output is flowing" into a synthetic
 * PreToolUse and "quiet for a while" into PostToolUse + Stop. This provider
 * only normalizes those synthetic events; it installs nothing, so it is NOT
 * in the hook provider list (no consent ask, no settings file).
 */

import type { AgentEvent, HookProvider } from '../../../../core/src/provider.js';

/** The tool name the launcher reports while Freebuff's output flows. */
export const FREEBUFF_WORKING_TOOL = 'FreebuffWorking';

function normalizeHookEvent(
  raw: Record<string, unknown>,
): { sessionId: string; event: AgentEvent } | null {
  const eventName = raw.hook_event_name;
  const sessionId = raw.session_id;
  if (typeof eventName !== 'string' || typeof sessionId !== 'string') return null;
  switch (eventName) {
    case 'PreToolUse':
      return {
        sessionId,
        event: {
          kind: 'toolStart',
          toolId: `term-${Date.now()}`,
          toolName: typeof raw.tool_name === 'string' ? raw.tool_name : FREEBUFF_WORKING_TOOL,
          input: {},
        },
      };
    case 'PostToolUse':
      return { sessionId, event: { kind: 'toolEnd', toolId: 'current' } };
    case 'Stop':
      return { sessionId, event: { kind: 'turnEnd' } };
    default:
      return null;
  }
}

/** A terminal-only CLI, read off its output like Freebuff (see the launcher). */
export function terminalCliProvider(id: string, displayName: string): HookProvider {
  return { ...freebuffProvider, id, displayName };
}

export const freebuffProvider: HookProvider = {
  kind: 'hook',
  id: 'freebuff',
  displayName: 'Freebuff',
  protocolVersion: 1,
  normalizeHookEvent,
  installHooks: async () => {},
  uninstallHooks: async () => {},
  areHooksInstalled: () => Promise.resolve(false),
  consentDisclosure: () => ({ headline: '', disclosure: '' }),
  formatToolStatus: () => 'Working…',
  permissionExemptTools: new Set([FREEBUFF_WORKING_TOOL]),
  subagentToolNames: new Set<string>(),
  readingTools: new Set<string>(),
};

/** fcc-claude: Claude Code through the user's own NVIDIA NIM proxy (fcc). It
 *  starts a proxy and then Claude in one command, so the office treats it as a
 *  terminal CLI rather than through Claude's hooks. */
export const fccProvider: HookProvider = terminalCliProvider('fcc', 'fcc-Claude');

/** GitHub Copilot CLI (`copilot`, npm @github/copilot): a terminal coder on the
 *  user's Copilot plan. No hooks the office can read, so terminal activity. */
export const copilotProvider: HookProvider = terminalCliProvider('copilot', 'Copilot');
