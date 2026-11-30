/**
 * AI Office: terminal coders (Claude, Freebuff) come back after a restart.
 *
 * Every coder hired in the office is remembered in
 * ~/.pixel-agents/ai-office-coders.json with its folder, name and look (and
 * Claude's session, so it resumes the same conversation). When AI Office
 * starts, each is started again. A coder leaves the list only when the VD
 * removes it from the office (the card's x) — a server shutdown, which ends
 * every terminal, does not count.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentRuntime } from '../agentRuntime.js';
import type { AgentStateStore } from '../agentStateStore.js';
import { SERVER_JSON_DIR } from '../constants.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';
import type { HookProvider } from '../../../core/src/provider.js';
import { launchCliAgent } from '../terminal/cliAgentLauncher.js';
import { launchStandaloneAgent } from '../terminal/standaloneAgentLauncher.js';
import type { TerminalSessions } from '../terminal/terminalSessions.js';

/** "Claude" in the office means Claude on the user's own plan: pinned, so a
 *  default another tool set (fcc's NVIDIA model) can't hijack it. */
export const CLAUDE_PRO_MODEL = 'opus';

export type CoderAi = 'claude' | 'freebuff' | 'fcc' | 'copilot';

export interface SavedCoder {
  key: string;
  ai: CoderAi;
  directoryPath: string;
  name?: string;
  palette?: number;
  /** Claude: resume this session (and its transcript) on restart. */
  sessionId?: string;
  transcript?: string;
  /** Started by the office for one project's work: closed when idle, never brought back. */
  temporary?: boolean;
  /** A temporary Claude closed while idle: the next one in its folder resumes its session. */
  parked?: boolean;
}

interface Deps {
  store: AgentStateStore;
  runtime: AgentRuntime;
  ptyManager: TerminalSessions;
  claudeProvider: HookProvider;
  bypassPermissions: boolean;
}

const FILE = 'ai-office-coders.json';

function file(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
}

function load(): SavedCoder[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf-8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (c): c is SavedCoder =>
        typeof c === 'object' &&
        c !== null &&
        typeof (c as SavedCoder).key === 'string' &&
        ['claude', 'freebuff', 'fcc', 'copilot'].includes((c as SavedCoder).ai) &&
        typeof (c as SavedCoder).directoryPath === 'string',
    );
  } catch {
    return [];
  }
}

function save(coders: SavedCoder[]): void {
  try {
    writeJsonAtomic(file(), coders);
  } catch (err) {
    console.error('[Pixel Agents] AI Office: could not save coders:', err);
  }
}

/** Live office agent id → saved coder key. */
const keyByAgent = new Map<number, string>();

/** Remember a coder just hired (agentId is its office agent). */
/** The name a coder gets when nobody named it (shown over its head). */
export const CODER_TITLES: Record<CoderAi, string> = {
  claude: 'Claude',
  freebuff: 'Freebuff',
  fcc: 'fcc-Claude',
  copilot: 'Copilot',
};

export function rememberCoder(
  store: AgentStateStore,
  agentId: number,
  ai: CoderAi,
  directoryPath: string,
  temporary = false,
): void {
  const agent = store.get(agentId);
  if (agent && !agent.agentName) {
    agent.agentName = CODER_TITLES[ai];
    store.broadcast({ type: 'agentTeamInfo', id: agentId, agentName: agent.agentName });
  }
  const coder: SavedCoder = {
    key: crypto.randomUUID(),
    ai,
    directoryPath,
    ...(temporary ? { temporary: true } : {}),
    ...(agent?.agentName ? { name: agent.agentName } : {}),
    ...(agent?.palette !== undefined ? { palette: agent.palette } : {}),
    ...(ai === 'claude' && agent ? { sessionId: agent.sessionId, transcript: agent.jsonlFile } : {}),
  };
  save([...load(), coder]);
  keyByAgent.set(agentId, coder.key);
}

/** The VD removed this agent from the office: don't bring it back. */
export function forgetCoder(agentId: number): void {
  const key = keyByAgent.get(agentId);
  if (!key) return;
  keyByAgent.delete(agentId);
  save(load().filter((c) => c.key !== key));
}

/**
 * A temporary coder closed for being idle. A Claude keeps its record (session
 * and transcript) so the next one started in the same folder resumes it: one
 * conversation that remembers, instead of a fresh one per task. Others are forgotten.
 */
export function parkCoder(agentId: number): void {
  const key = keyByAgent.get(agentId);
  if (!key) return;
  keyByAgent.delete(agentId);
  const coders = load();
  const coder = coders.find((c) => c.key === key);
  if (!coder || coder.ai !== 'claude' || !coder.sessionId || !coder.transcript) {
    save(coders.filter((c) => c.key !== key));
    return;
  }
  coder.parked = true;
  // One parked Claude per folder: the newest.
  const dir = path.resolve(coder.directoryPath).toLowerCase();
  save(coders.filter((c) => c.key === key || !(c.parked && path.resolve(c.directoryPath).toLowerCase() === dir)));
}

/** Keep a coder's name for its next start. */
export function renameCoder(agentId: number, name: string): void {
  const key = keyByAgent.get(agentId);
  if (!key) return;
  const coders = load();
  const coder = coders.find((c) => c.key === key);
  if (coder) {
    coder.name = name;
    save(coders);
  }
}

/** Start every remembered coder again (server start). */
export function relaunchCoders(deps: Deps): number {
  const { store, runtime, ptyManager } = deps;
  if (!ptyManager.isAvailable()) return 0;
  let started = 0;
  const kept: SavedCoder[] = [];
  for (const coder of load()) {
    // A project's temporary copy: started again when the project gets work.
    if (coder.temporary) continue;
    if (!fs.existsSync(coder.directoryPath)) {
      // Its project folder was deleted: a standing coder carries on in the office's own folder.
      console.warn(`[Pixel Agents] AI Office: ${coder.directoryPath} is gone; ${coder.name ?? coder.ai} moves to _Kontor.`);
      coder.directoryPath = officeHome();
      delete coder.sessionId;
      delete coder.transcript;
    }
    let agentId: number | null;
    if (coder.ai === 'claude') {
      const canResume =
        !!coder.sessionId && !!coder.transcript && fs.existsSync(coder.transcript);
      agentId = launchStandaloneAgent(
        { store, runtime, ptyManager, provider: deps.claudeProvider },
        {
          directoryPath: coder.directoryPath,
          bypassPermissions: deps.bypassPermissions,
          palette: coder.palette,
          model: CLAUDE_PRO_MODEL,
          ...(canResume ? { resume: { sessionId: coder.sessionId!, transcript: coder.transcript! } } : {}),
        },
      );
    } else {
      agentId = launchCliAgent({ store, runtime, ptyManager }, coder.ai, {
        directoryPath: coder.directoryPath,
        skipPermissions: deps.bypassPermissions,
        palette: coder.palette,
      });
    }
    kept.push(coder);
    if (agentId === null) continue;
    started++;
    keyByAgent.set(agentId, coder.key);
    const agent = store.get(agentId);
    if (agent && coder.ai === 'claude') {
      // A fresh session (nothing to resume) is the one to resume next time.
      coder.sessionId = agent.sessionId;
      coder.transcript = agent.jsonlFile;
    }
    if (agent) {
      // Unnamed (Copilot was): its AI's name, kept from now on.
      coder.name = coder.name || CODER_TITLES[coder.ai];
      agent.agentName = coder.name;
      store.broadcast({ type: 'agentTeamInfo', id: agentId, agentName: coder.name });
    }
  }
  save(kept);
  return started;
}

/** The saved record of an office coder (its AI and its folder). */
export function coderOf(agentId: number): SavedCoder | undefined {
  const key = keyByAgent.get(agentId);
  return key ? load().find((c) => c.key === key) : undefined;
}

/** The office's coders of one AI working in one folder (agent ids). */
export function codersIn(ai: CoderAi, directoryPath: string): number[] {
  const want = path.resolve(directoryPath).toLowerCase();
  const out: number[] = [];
  for (const [agentId, key] of keyByAgent) {
    const c = load().find((x) => x.key === key);
    if (c && c.ai === ai && path.resolve(c.directoryPath).toLowerCase() === want) out.push(agentId);
  }
  return out;
}

/** Start a coder in a folder and remember it (as the hire endpoint does). */
export function hireCoder(
  deps: Omit<Deps, 'bypassPermissions'> & { bypassPermissions: boolean },
  ai: CoderAi,
  directoryPath: string,
  name?: string,
  temporary = false,
): number | null {
  const { store, runtime, ptyManager } = deps;
  // A project's Claude closed while idle comes back as the same conversation.
  const dir = path.resolve(directoryPath).toLowerCase();
  const parked =
    ai === 'claude' && temporary
      ? load().find(
          (c) =>
            c.parked &&
            c.ai === 'claude' &&
            path.resolve(c.directoryPath).toLowerCase() === dir &&
            !!c.sessionId &&
            !!c.transcript &&
            fs.existsSync(c.transcript),
        )
      : undefined;
  const agentId =
    ai === 'claude'
      ? launchStandaloneAgent(
          { store, runtime, ptyManager, provider: deps.claudeProvider },
          {
            directoryPath,
            bypassPermissions: deps.bypassPermissions,
            model: CLAUDE_PRO_MODEL,
            ...(parked ? { palette: parked.palette, resume: { sessionId: parked.sessionId!, transcript: parked.transcript! } } : {}),
          },
        )
      : launchCliAgent({ store, runtime, ptyManager }, ai, { directoryPath, skipPermissions: deps.bypassPermissions });
  if (agentId === null) return null;
  const agent = store.get(agentId);
  if (agent && name) {
    agent.agentName = name;
    store.broadcast({ type: 'agentTeamInfo', id: agentId, agentName: name });
  }
  if (parked) {
    const coders = load();
    const saved = coders.find((c) => c.key === parked.key);
    if (saved) {
      delete saved.parked;
      if (name) saved.name = name;
      save(coders);
      keyByAgent.set(agentId, saved.key);
      return agentId;
    }
  }
  rememberCoder(store, agentId, ai, directoryPath, temporary);
  return agentId;
}

/**
 * The standing coders' own folder, outside every project (Desktop\AI-Projekt\_Kontor):
 * deleting a project must not take the office's Claude, Copilot or Freebuff with it.
 */
export function officeHome(): string {
  const desktop = path.join(os.homedir(), 'Desktop');
  const dir = path.join(fs.existsSync(desktop) ? desktop : os.homedir(), 'AI-Projekt', '_Kontor');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The saved coders (temporary copies included). */
export function savedCoders(): SavedCoder[] {
  return load();
}

/** The office's coders whose folder is `directoryPath` (agent ids). */
export function codersInFolder(directoryPath: string): number[] {
  const want = path.resolve(directoryPath).toLowerCase();
  const out: number[] = [];
  for (const [agentId, key] of keyByAgent) {
    const c = load().find((x) => x.key === key);
    if (c && path.resolve(c.directoryPath).toLowerCase() === want) out.push(agentId);
  }
  return out;
}
