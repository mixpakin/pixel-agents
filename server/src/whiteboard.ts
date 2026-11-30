/**
 * AI Office whiteboard: the office's task board, kept in
 * ~/.pixel-agents/whiteboard.json and served to the standalone whiteboard page
 * (webview-ui/public/whiteboard.html) over /api/whiteboard.
 *
 * Framework-free: validation, persistence and the agent list the board
 * assigns tasks to. The Fastify routes live in httpServer.ts.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentStateStore } from './agentStateStore.js';
import { SERVER_JSON_DIR } from './constants.js';
import { writeJsonAtomic } from './jsonFileWatcher.js';
import type { TerminalSessions } from './terminal/terminalSessions.js';

/** The board's columns, left to right. */
export const WHITEBOARD_COLUMNS = ['ideas', 'todo', 'doing', 'review', 'done'] as const;
export type WhiteboardColumn = (typeof WHITEBOARD_COLUMNS)[number];

export interface WhiteboardTask {
  id: string;
  title: string;
  note?: string;
  column: WhiteboardColumn;
  /** The agent the task is given to (an office agent id). */
  agentId?: number;
  createdAt: number;
  /** When the task was last typed into its agent's terminal. */
  sentAt?: number;
  /** The project (its folder path) the task belongs to. */
  project?: string;
  /** Who handed it out, when a manager delegated it. */
  from?: string;
}

export interface WhiteboardAgent {
  id: number;
  /** The name the VD gave it (shown above its head), if any. */
  agentName?: string;
  /** "GPT" for Codex, "Claude" otherwise, plus the folder it works in. */
  name: string;
  providerId: string;
  directoryName?: string;
  status: 'working' | 'waiting' | 'idle';
  /** True when the office runs this agent's terminal, so a task can be sent. */
  canSend: boolean;
}

/** How each CLI is named on the board. */
const STAFF_TITLES: Record<string, string> = {
  claude: 'Claude',
  codex: 'GPT',
  freebuff: 'Freebuff',
  fcc: 'fcc-Claude',
  copilot: 'Copilot',
  api: 'Chatt-AI',
};

const FILE_NAME = 'whiteboard.json';
const MAX_TASKS = 500;
const MAX_TITLE_CHARS = 500;
const MAX_NOTE_CHARS = 4000;

export function whiteboardFilePath(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE_NAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate a task list from the page (or the file). Null when malformed. */
export function parseWhiteboardTasks(raw: unknown): WhiteboardTask[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_TASKS) return null;
  const tasks: WhiteboardTask[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) return null;
    const { id, title, note, column, agentId, createdAt, sentAt, project, from } = item;
    if (typeof id !== 'string' || id.length === 0 || id.length > 64 || seen.has(id)) return null;
    if (typeof title !== 'string' || title.length > MAX_TITLE_CHARS) return null;
    if (note !== undefined && (typeof note !== 'string' || note.length > MAX_NOTE_CHARS)) {
      return null;
    }
    if (!WHITEBOARD_COLUMNS.includes(column as WhiteboardColumn)) return null;
    if (agentId !== undefined && agentId !== null && !Number.isInteger(agentId)) return null;
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
    if (sentAt !== undefined && (typeof sentAt !== 'number' || !Number.isFinite(sentAt))) {
      return null;
    }
    if (project !== undefined && (typeof project !== 'string' || project.length > 1000)) return null;
    if (from !== undefined && (typeof from !== 'string' || from.length > 60)) return null;
    seen.add(id);
    tasks.push({
      id,
      title,
      ...(note ? { note } : {}),
      column: column as WhiteboardColumn,
      ...(typeof agentId === 'number' ? { agentId } : {}),
      createdAt,
      ...(typeof sentAt === 'number' ? { sentAt } : {}),
      ...(typeof project === 'string' && project ? { project } : {}),
      ...(typeof from === 'string' && from ? { from } : {}),
    });
  }
  return tasks;
}

/** The saved board; an empty one when there is none or it is unreadable. */
export function loadWhiteboard(filePath = whiteboardFilePath()): WhiteboardTask[] {
  try {
    return parseWhiteboardTasks(JSON.parse(fs.readFileSync(filePath, 'utf-8'))) ?? [];
  } catch {
    return [];
  }
}

export function saveWhiteboard(tasks: WhiteboardTask[], filePath = whiteboardFilePath()): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeJsonAtomic(filePath, tasks);
}

/** The office's agents as the board offers them (main agents only). */
export function whiteboardAgents(
  store: AgentStateStore,
  ptyManager: TerminalSessions | undefined,
): WhiteboardAgent[] {
  const agents: WhiteboardAgent[] = [];
  for (const [id, agent] of store) {
    if (agent.leadAgentId !== undefined) continue; // teammates follow their lead
    const providerId = agent.providerId ?? 'claude';
    const who = STAFF_TITLES[providerId] ?? providerId;
    const name = agent.agentName
      ? `${agent.agentName} (${who})`
      : agent.directoryName
        ? `${who} · ${agent.directoryName}`
        : `${who} #${id}`;
    agents.push({
      id,
      ...(agent.agentName ? { agentName: agent.agentName } : {}),
      name,
      providerId,
      ...(agent.directoryName ? { directoryName: agent.directoryName } : {}),
      status: agent.turnActive ? 'working' : agent.isWaiting ? 'waiting' : 'idle',
      canSend: !!ptyManager?.has(id) && !ptyManager.get(id)?.hasExited,
    });
  }
  return agents;
}

/**
 * Type a task into an agent's terminal and press Enter, as if the user had.
 * One line only: newlines would submit early, so they become spaces.
 * False when the office does not run this agent's terminal.
 */
export function sendTaskToAgent(
  ptyManager: TerminalSessions | undefined,
  agentId: number,
  text: string,
  options: { paste?: boolean } = {},
): boolean {
  const session = ptyManager?.get(agentId);
  if (!session || session.hasExited) return false;
  const line = text.replace(/[\r\n]+/g, ' ').trim();
  if (!line) return false;
  // Some TUIs (Freebuff) drop typed text that arrives as one burst but take a
  // bracketed paste, as a real terminal sends for pasted text.
  session.write(options.paste ? `\x1b[200~${line}\x1b[201~` : line);
  // Enter as its own write, a moment later, so the TUI sees typed text
  // followed by a submit rather than one pasted block.
  setTimeout(() => {
    if (!session.hasExited) session.write('\r');
  }, 150);
  return true;
}
