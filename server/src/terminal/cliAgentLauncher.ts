/**
 * Launch a CLI agent that has no hooks and no transcript (Freebuff) in a
 * server-side terminal, and give it a character in the office.
 *
 * Its activity is read off the terminal: output flowing = working, quiet =
 * waiting for you. Those changes are fed to the runtime as synthetic hook
 * events from the CLI's provider (providers/terminal/), so the character
 * moves exactly like a hooked agent's.
 */

import * as crypto from 'crypto';

import type { HookProvider } from '../../core/src/provider.js';
import type { AgentRuntime } from '../agentRuntime.js';
import { createAgentState } from '../agentState.js';
import type { AgentStateStore } from '../agentStateStore.js';
import { directoryAt } from '../directories.js';
import { directoryNameFor, hostDirectory } from '../hostDirectory.js';
import { assignPaletteIfNeeded } from '../paletteAssigner.js';
import {
  copilotProvider,
  fccProvider,
  FREEBUFF_WORKING_TOOL,
  freebuffProvider,
} from '../providers/terminal/freebuff.js';
import { inheritedEnv, terminalEnv } from './terminalEnv.js';
import { trustProjectsForCopilot } from './copilotTrust.js';
import { windowsShellWrap } from './standaloneAgentLauncher.js';
import type { TerminalSession, TerminalSessions } from './terminalSessions.js';

/** CLIs this launcher knows: the command a user would type. */
export const TERMINAL_CLIS: Record<
  'freebuff' | 'fcc' | 'copilot',
  { command: string; provider: HookProvider; skipPermissionsArgs?: string[] }
> = {
  freebuff: { command: 'freebuff', provider: freebuffProvider },
  fcc: { command: 'fcc-claude', provider: fccProvider },
  // Copilot asks before every tool (create a file, run a command); with the
  // office's Skip Permissions on it runs them as Claude does.
  copilot: { command: 'copilot', provider: copilotProvider, skipPermissionsArgs: ['--allow-all-tools', '--allow-all-paths'] },
};
export type TerminalCli = keyof typeof TERMINAL_CLIS;

/** Output sampling window. */
const ACTIVITY_WINDOW_MS = 1000;
/** Bytes of output within one window that count as "working" (a blinking
 *  cursor or a clock does not; a model streaming text does). */
const ACTIVITY_MIN_BYTES = 80;
/** Quiet this long after working = done, waiting for you. */
const IDLE_AFTER_MS = 6000;

export interface CliLaunchDeps {
  store: AgentStateStore;
  runtime: AgentRuntime;
  ptyManager: TerminalSessions;
}

export function isTerminalCli(value: unknown): value is TerminalCli {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TERMINAL_CLIS, value);
}

/** Start `cli` in `directoryPath`. Returns the agent id, or null on failure. */
export function launchCliAgent(
  deps: CliLaunchDeps,
  cli: TerminalCli,
  options: { directoryPath?: string; palette?: number; skipPermissions?: boolean } = {},
): number | null {
  const { store, runtime, ptyManager } = deps;
  if (!ptyManager.isAvailable()) {
    console.error(`[Pixel Agents] Terminal: cannot launch -- ${ptyManager.unavailableReason()}`);
    return null;
  }
  const { command, provider, skipPermissionsArgs } = TERMINAL_CLIS[cli];
  const cwd = options.directoryPath ?? process.cwd();
  // A new project shouldn't stop Copilot at "Do you trust the files in this folder?".
  if (cli === 'copilot') trustProjectsForCopilot(cwd);
  const sessionId = `${provider.id}-${crypto.randomUUID()}`;
  const id = store.nextAgentId.current++;
  const directory = directoryAt(cwd, [hostDirectory()]);

  const agent = createAgentState({
    id,
    sessionId,
    isExternal: false,
    projectDir: cwd,
    jsonlFile: '',
    hooksOnly: true,
    hookDelivered: true,
    directoryName: directory?.name ?? directoryNameFor(cwd),
    providerId: provider.id,
  });
  assignPaletteIfNeeded(agent, store, { picked: options.palette, directory });

  // Windows: through cmd.exe /k (npm .cmd shims; errors stay readable).
  const shell = windowsShellWrap(command, options.skipPermissions ? (skipPermissionsArgs ?? []) : []);
  let session;
  try {
    session = ptyManager.create({
      agentId: id,
      command: shell.command,
      args: shell.args,
      cwd,
      env: terminalEnv(inheritedEnv(provider)),
    });
  } catch (err) {
    store.nextAgentId.current--;
    console.error(`[Pixel Agents] Terminal: ${command} spawn failed: ${String(err)}`);
    return null;
  }

  store.set(id, agent);
  runtime.registerAgent(sessionId, id);
  store.broadcast({ type: 'terminalSessionOpened', agentId: id });

  watchTerminalActivity(deps, session, {
    agentId: id,
    sessionId,
    providerId: provider.id,
    cwd,
    label: command,
    onExit: () => {
      if (store.has(id)) {
        runtime.unregisterAgent(sessionId);
        runtime.closeAgent(id);
      }
    },
  });

  runtime.activeAgentId.current = id;
  store.persist();
  console.log(`[Pixel Agents] Terminal: Agent ${id} - spawned ${command} in ${cwd}`);
  return id;
}

/**
 * Read an office terminal's output as the agent's activity: output flowing =
 * working (a synthetic PreToolUse), quiet for a while = done (PostToolUse +
 * Stop), fed to the runtime as `providerId`'s hook events for `sessionId`.
 * `onExit` runs after the terminal closes (the panel is told either way).
 */
export function watchTerminalActivity(
  deps: Pick<CliLaunchDeps, 'store' | 'runtime'>,
  session: TerminalSession,
  options: {
    agentId: number;
    sessionId: string;
    providerId: string;
    cwd: string;
    label: string;
    /** Status shown while working (providers that print tool_input.text). */
    workingText?: string;
    onExit: () => void;
  },
): void {
  const { store, runtime } = deps;
  const fire = (hookEventName: string): void => {
    runtime.handleHookEvent(options.providerId, {
      session_id: options.sessionId,
      hook_event_name: hookEventName,
      cwd: options.cwd,
      ...(hookEventName === 'PreToolUse'
        ? {
            tool_name: FREEBUFF_WORKING_TOOL,
            ...(options.workingText ? { tool_input: { text: options.workingText } } : {}),
          }
        : {}),
    });
  };

  let windowBytes = 0;
  let working = false;
  let lastActiveAt = 0;
  const stopData = session.onData((chunk) => {
    windowBytes += chunk.length;
  });
  const timer = setInterval(() => {
    const now = Date.now();
    if (windowBytes >= ACTIVITY_MIN_BYTES) {
      lastActiveAt = now;
      if (!working) {
        working = true;
        fire('PreToolUse');
      }
    }
    windowBytes = 0;
    if (working && now - lastActiveAt >= IDLE_AFTER_MS) {
      working = false;
      fire('PostToolUse');
      fire('Stop');
    }
  }, ACTIVITY_WINDOW_MS);

  session.onExit((exit) => {
    clearInterval(timer);
    stopData();
    console.log(
      `[Pixel Agents] Terminal: Agent ${options.agentId} (${options.label}) - exited (code ${exit.exitCode})`,
    );
    store.broadcast({ type: 'terminalSessionClosed', agentId: options.agentId, exitCode: exit.exitCode });
    options.onExit();
  });
}
