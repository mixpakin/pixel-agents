/**
 * AI Office staff: the chat employees hired with an API key, and the names
 * the user gives every agent in the office.
 *
 * - ~/.pixel-agents/ai-office-staff.json  the API staff (no keys in it)
 * - ~/.pixel-agents/ai-office-keys.json   their keys, mode 0600, never sent
 *                                         back to any page
 *
 * Each API employee gets a character in the office: a hooks-only agent with
 * no terminal, driven by synthetic events from apiStaffProvider. A name is the
 * agent's `agentName`, which the office draws above the head.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentRuntime } from '../agentRuntime.js';
import { createAgentState } from '../agentState.js';
import type { AgentStateStore } from '../agentStateStore.js';
import { SERVER_JSON_DIR } from '../constants.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';
import { assignPaletteIfNeeded } from '../paletteAssigner.js';
import { API_STAFF_PROVIDER_ID } from '../providers/terminal/apiStaff.js';
import type { LlmTarget } from './llm.js';
import { TERMINAL_CLIS, watchTerminalActivity } from '../terminal/cliAgentLauncher.js';
import { windowsShellWrap } from '../terminal/standaloneAgentLauncher.js';
import { inheritedEnv, terminalEnv } from '../terminal/terminalEnv.js';
import type { TerminalSessions } from '../terminal/terminalSessions.js';
import { renameCoder } from './coders.js';
import { cleanApiKey, serviceById } from './llm.js';
import type { UsageLimit, UsageView } from './usage.js';
import { defaultLimit, usageView } from './usage.js';

export interface ApiStaffMember {
  id: string;
  name: string;
  role: string;
  service: string;
  model: string;
  /** Only for service "custom". */
  baseUrl?: string;
  /** Its own office terminal, running a coder CLI (fcc-claude) in a project,
   *  so the same employee both chats and codes. */
  terminal?: { cli: 'fcc'; directoryPath: string };
  /** The VD's limit for the HP bar; absent = the service's default. */
  limit?: UsageLimit;
}

const STAFF_FILE = 'ai-office-staff.json';
const KEYS_FILE = 'ai-office-keys.json';
const MAX_NAME = 40;
const MAX_ROLE = 300;

function dir(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  return name || null;
}

export function cleanRole(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().slice(0, MAX_ROLE) : '';
}

export function loadStaff(): ApiStaffMember[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir(), STAFF_FILE), 'utf-8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (m): m is ApiStaffMember =>
        isRecord(m) &&
        typeof m.id === 'string' &&
        typeof m.name === 'string' &&
        typeof m.service === 'string' &&
        typeof m.model === 'string',
    );
  } catch {
    return [];
  }
}

function saveStaff(staff: ApiStaffMember[]): void {
  writeJsonAtomic(path.join(dir(), STAFF_FILE), staff);
}

function loadKeys(): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir(), KEYS_FILE), 'utf-8')) as unknown;
    return isRecord(raw)
      ? Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === 'string')) as Record<
          string,
          string
        >
      : {};
  } catch {
    return {};
  }
}

function saveKeys(keys: Record<string, string>): void {
  fs.mkdirSync(dir(), { recursive: true });
  const file = path.join(dir(), KEYS_FILE);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(keys, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort on Windows */
  }
}

/** The limit the employee's HP bar counts against. */
export function limitOf(member: ApiStaffMember, baseUrl: string): UsageLimit {
  const l = member.limit;
  return l && Number.isFinite(l.calls) && l.calls > 0 && (l.period === 'day' || l.period === 'total')
    ? l
    : defaultLimit(baseUrl);
}

/** What is left of the employee's limit (null without a key). */
export function usageOf(member: ApiStaffMember): UsageView | null {
  const target = targetFor(member);
  if (!target) return null;
  return usageView(target.baseUrl, cleanApiKey(target.apiKey), limitOf(member, target.baseUrl));
}

/** Where and how to call this employee's model. Null without a key. */
export function targetFor(member: ApiStaffMember): LlmTarget | null {
  const apiKey = loadKeys()[member.id];
  if (!apiKey) return null;
  const baseUrl = member.service === 'custom' ? member.baseUrl : serviceById(member.service)?.baseUrl;
  if (!baseUrl) return null;
  return { baseUrl, apiKey, model: member.model, usagePeriod: limitOf(member, baseUrl).period };
}

/** The office's link between API staff and their characters (staff id → agent id). */
export class StaffRoster {
  private agentByStaff = new Map<string, number>();

  constructor(
    private readonly store: AgentStateStore,
    private readonly runtime: AgentRuntime,
    private readonly ptyManager?: TerminalSessions,
  ) {}

  /** Put every saved API employee in the office (server start). */
  seatAll(): void {
    for (const member of loadStaff()) this.seat(member);
  }

  agentIdOf(staffId: string): number | undefined {
    const id = this.agentByStaff.get(staffId);
    return id !== undefined && this.store.has(id) ? id : undefined;
  }

  staffIdOfAgent(agentId: number): string | undefined {
    for (const [staffId, id] of this.agentByStaff) if (id === agentId) return staffId;
    return undefined;
  }

  /** Give an API employee a character (no-op when it already has one). */
  seat(member: ApiStaffMember): number {
    const existing = this.agentIdOf(member.id);
    if (existing !== undefined) return existing;
    const id = this.store.nextAgentId.current++;
    const agent = createAgentState({
      id,
      sessionId: `api-${member.id}`,
      isExternal: false,
      projectDir: '',
      jsonlFile: '',
      hooksOnly: true,
      hookDelivered: true,
      directoryName: member.role ? member.role.slice(0, 30) : undefined,
      providerId: API_STAFF_PROVIDER_ID,
      agentName: member.name,
    });
    assignPaletteIfNeeded(agent, this.store, {});
    this.store.set(id, agent);
    this.runtime.registerAgent(agent.sessionId, id);
    this.agentByStaff.set(member.id, id);
    this.broadcastName(id, member.name);
    if (member.terminal) this.startTerminal(member, id);
    return id;
  }

  /** Open the employee's own terminal (its coder CLI) on its character. */
  private startTerminal(member: ApiStaffMember, agentId: number): boolean {
    const pty = this.ptyManager;
    const spec = member.terminal;
    if (!pty || !spec || !pty.isAvailable() || pty.has(agentId)) return false;
    if (!fs.existsSync(spec.directoryPath)) {
      console.warn(`[Pixel Agents] AI Office: ${spec.directoryPath} is gone; ${member.name} gets no terminal.`);
      return false;
    }
    const { command, provider } = TERMINAL_CLIS[spec.cli];
    const shell = windowsShellWrap(command, []);
    let session;
    try {
      session = pty.create({
        agentId,
        command: shell.command,
        args: shell.args,
        cwd: spec.directoryPath,
        env: terminalEnv(inheritedEnv(provider)),
      });
    } catch (err) {
      console.error(`[Pixel Agents] AI Office: ${member.name}'s terminal failed: ${String(err)}`);
      return false;
    }
    this.store.broadcast({ type: 'terminalSessionOpened', agentId });
    watchTerminalActivity({ store: this.store, runtime: this.runtime }, session, {
      agentId,
      sessionId: `api-${member.id}`,
      providerId: API_STAFF_PROVIDER_ID,
      cwd: spec.directoryPath,
      label: `${member.name}: ${command}`,
      workingText: 'Kodar…',
      // The employee stays in the office (it still chats); only the terminal ends.
      onExit: () => {},
    });
    console.log(`[Pixel Agents] AI Office: ${member.name} got a terminal (${command}) in ${spec.directoryPath}`);
    return true;
  }

  /** Give an employee its own coder terminal in a project (null = take it away). */
  setTerminal(staffId: string, directoryPath: string | null): boolean {
    const staff = loadStaff();
    const member = staff.find((m) => m.id === staffId);
    if (!member) return false;
    const agentId = this.agentIdOf(staffId);
    if (agentId !== undefined) this.ptyManager?.dispose(agentId);
    if (directoryPath) member.terminal = { cli: 'fcc', directoryPath };
    else delete member.terminal;
    saveStaff(staff);
    if (directoryPath && agentId !== undefined) {
      // dispose() ends the old one asynchronously: start the new one after it.
      setTimeout(() => this.startTerminal(member, agentId), 500);
    }
    return true;
  }

  hire(input: {
    name: string;
    role: string;
    service: string;
    model: string;
    apiKey: string;
    baseUrl?: string;
  }): ApiStaffMember {
    const member: ApiStaffMember = {
      id: crypto.randomUUID(),
      name: input.name,
      role: input.role,
      service: input.service,
      model: input.model,
      ...(input.service === 'custom' && input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    };
    saveStaff([...loadStaff(), member]);
    saveKeys({ ...loadKeys(), [member.id]: input.apiKey });
    this.seat(member);
    return member;
  }

  update(
    staffId: string,
    patch: { name?: string; role?: string; model?: string; apiKey?: string; limit?: UsageLimit },
  ): boolean {
    const staff = loadStaff();
    const member = staff.find((m) => m.id === staffId);
    if (!member) return false;
    if (patch.name) member.name = patch.name;
    if (patch.role !== undefined) member.role = patch.role;
    if (patch.model) member.model = patch.model;
    if (patch.limit) member.limit = patch.limit;
    saveStaff(staff);
    if (patch.apiKey) saveKeys({ ...loadKeys(), [staffId]: patch.apiKey });
    const agentId = this.agentIdOf(staffId);
    if (agentId !== undefined && patch.name) this.rename(agentId, patch.name);
    return true;
  }

  /** Let an API employee go: off the staff list, key deleted, character gone. */
  fire(staffId: string): void {
    saveStaff(loadStaff().filter((m) => m.id !== staffId));
    const keys = loadKeys();
    delete keys[staffId];
    saveKeys(keys);
    const agentId = this.agentIdOf(staffId);
    this.agentByStaff.delete(staffId);
    if (agentId !== undefined) {
      this.ptyManager?.dispose(agentId);
      this.runtime.closeAgent(agentId);
    }
  }

  /** Name ANY office agent (terminal or API); drawn above its head. */
  rename(agentId: number, name: string): boolean {
    const agent = this.store.get(agentId);
    if (!agent) return false;
    agent.agentName = name;
    this.broadcastName(agentId, name);
    this.store.persist();
    renameCoder(agentId, name);
    const staffId = this.staffIdOfAgent(agentId);
    if (staffId) {
      const staff = loadStaff();
      const member = staff.find((m) => m.id === staffId);
      if (member && member.name !== name) {
        member.name = name;
        saveStaff(staff);
      }
    }
    return true;
  }

  private broadcastName(id: number, name: string): void {
    const agent = this.store.get(id);
    this.store.broadcast({
      type: 'agentTeamInfo',
      id,
      teamName: agent?.teamName,
      agentName: name,
      isTeamLead: agent?.isTeamLead,
      leadAgentId: agent?.leadAgentId,
      teamUsesTmux: agent?.teamUsesTmux,
    });
  }
}
