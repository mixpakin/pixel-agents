/**
 * Chat employees (API staff) as office agents. They have no CLI, no hooks and
 * no terminal: the AI Office chat (server/src/aiOffice/) drives their
 * characters with synthetic hook events. A PreToolUse whose tool_input.text
 * is set shows that text as the character's status line — that is how a
 * reply appears above the head. Not a hook provider: nothing is installed.
 */

import type { AgentEvent, HookProvider } from '../../../../core/src/provider.js';

export const API_STAFF_PROVIDER_ID = 'api';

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
          toolId: `say-${Date.now()}`,
          toolName: typeof raw.tool_name === 'string' ? raw.tool_name : 'Say',
          input: typeof raw.tool_input === 'object' && raw.tool_input !== null ? raw.tool_input : {},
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

export const apiStaffProvider: HookProvider = {
  kind: 'hook',
  id: API_STAFF_PROVIDER_ID,
  displayName: 'AI Office chat',
  protocolVersion: 1,
  normalizeHookEvent,
  installHooks: async () => {},
  uninstallHooks: async () => {},
  areHooksInstalled: () => Promise.resolve(false),
  consentDisclosure: () => ({ headline: '', disclosure: '' }),
  formatToolStatus: (_toolName, input) => {
    const text = (input as { text?: unknown } | undefined)?.text;
    return typeof text === 'string' && text ? text : 'Tänker…';
  },
  permissionExemptTools: new Set(['Say', 'Think']),
  subagentToolNames: new Set<string>(),
  // "Think" shows the reading animation, "Say" the typing one.
  readingTools: new Set(['Think']),
};
