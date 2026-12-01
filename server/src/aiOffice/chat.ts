/**
 * AI Office group chat and conference room.
 *
 * The VD (the user) writes in the group chat; every chat employee (API staff
 * with a key) answers in turn, and its reply shows above its head in the
 * office. Rounds and calls are capped by settings the VD controls (also with
 * slash commands in the chat). A meeting runs a number of discussion rounds on
 * a topic and ends with a short list of ideas the VD approves or rejects.
 * "Nollställ" stops everything, makes the AIs forget the conversation so far,
 * and interrupts every terminal agent.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentRuntime } from '../agentRuntime.js';
import type { AgentStateStore } from '../agentStateStore.js';
import { SERVER_JSON_DIR } from '../constants.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';
import { API_STAFF_PROVIDER_ID } from '../providers/terminal/apiStaff.js';
import type { TerminalSessions } from '../terminal/terminalSessions.js';
import type { ChatMessage } from './llm.js';
import { chatCompletion } from './llm.js';
import type { ApiStaffMember, StaffRoster } from './staff.js';
import { loadStaff, targetFor } from './staff.js';

export interface ChatSettings {
  /** Rounds per VD message: 1 = everyone answers the VD once; more = they
   *  also answer each other. */
  chatRounds: number;
  /** Discussion rounds in a meeting before the summary. */
  conferenceRounds: number;
  /** Most ideas a meeting may propose. */
  ideasMax: number;
  /** Most model calls one chat message or meeting may spend. */
  maxCalls: number;
  /** Rounds of a coders' discussion (every terminal answers, then reads the others'). */
  coderRounds: number;
}

export const DEFAULT_CHAT_SETTINGS: ChatSettings = {
  chatRounds: 1,
  conferenceRounds: 2,
  ideasMax: 5,
  maxCalls: 20,
  coderRounds: 2,
};

const SETTING_LIMITS: Record<keyof ChatSettings, [number, number]> = {
  chatRounds: [1, 10],
  coderRounds: [1, 5],
  conferenceRounds: [1, 10],
  ideasMax: [1, 20],
  maxCalls: [1, 200],
};

export interface ChatEntry {
  id: number;
  at: number;
  /** 'VD', 'System' or an employee's name. */
  from: string;
  staffId?: string;
  text: string;
  /** 'dm' = a private chat between the VD and one employee (staffId). */
  kind: 'chat' | 'meeting' | 'system' | 'dm' | 'project';
  /** 'project': the project (its folder path) the entry belongs to. */
  project?: string;
}

export interface MeetingIdea {
  title: string;
  detail: string;
}

export interface MeetingState {
  topic: string;
  status: 'running' | 'decide' | 'done';
  ideas: MeetingIdea[];
  /** Who sits in the meeting (staff ids). */
  team?: string[];
  /** The log entry the meeting started at. */
  startId?: number;
}

/** Terminal coders that Nollställ must not send Esc to. */
const NO_ESC_PROVIDERS = new Set(['freebuff']);

const FILE = 'ai-office-chat.json';

/**
 * When the project's folder was made: a project made again under an old
 * name starts with an empty chat instead of the old project's history.
 */
export function projectBirth(project: string): number {
  try {
    const st = fs.statSync(project);
    return (st.birthtimeMs || st.ctimeMs) - 1000;
  } catch {
    return 0;
  }
}
const MAX_LOG = 600;
/** Transcript lines an employee is shown. */
const CONTEXT_LINES = 30;
/** How long a reply stays above the head. */
const BUBBLE_MS = 9000;
/** Characters of a reply shown above the head. */
const BUBBLE_CHARS = 70;

interface Persisted {
  settings?: Partial<ChatSettings>;
  log?: ChatEntry[];
  memoryFrom?: number;
}

function clampSetting(key: keyof ChatSettings, value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return null;
  const [lo, hi] = SETTING_LIMITS[key];
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

/** Pull the first JSON object out of a model's answer. */
export function parseIdeas(text: string, max: number): MeetingIdea[] {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const data = JSON.parse(text.slice(start, end + 1)) as { ideas?: unknown };
      if (Array.isArray(data.ideas)) {
        return data.ideas
          .map((i) => {
            const r = (i ?? {}) as { title?: unknown; detail?: unknown };
            return {
              title: typeof r.title === 'string' ? r.title.trim().slice(0, 200) : '',
              detail: typeof r.detail === 'string' ? r.detail.trim().slice(0, 1000) : '',
            };
          })
          .filter((i) => i.title)
          .slice(0, max);
      }
    } catch {
      /* fall through to line parsing */
    }
  }
  // No JSON: take numbered or bulleted lines.
  return text
    .split('\n')
    .map((l) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, '').trim())
    .filter((l) => l.length > 3)
    .slice(0, max)
    .map((l) => ({ title: l.slice(0, 200), detail: '' }));
}

/** Two replies saying much the same (most of their words shared). */
function sameGist(a: string, b: string): boolean {
  const words = (t: string) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  const x = words(a);
  const y = words(b);
  if (x.size === 0 || y.size === 0) return false;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / Math.min(x.size, y.size) >= 0.6;
}

export class AiOfficeChat {
  settings: ChatSettings = { ...DEFAULT_CHAT_SETTINGS };
  log: ChatEntry[] = [];
  meeting: MeetingState | null = null;
  /** The AIs only see the log from here on (moved by Nollställ). */
  private memoryFrom = 0;
  private nextId = 1;
  /** The group chat and the meeting run side by side, each with its own cap. */
  private runs: Partial<Record<'chat' | 'meeting', { calls: number; abort: AbortController }>> = {};
  private bubbleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Private chats waiting on an answer, by staff id. */
  private dms = new Map<string, AbortController>();

  constructor(
    private readonly roster: StaffRoster,
    private readonly runtime: AgentRuntime,
    private readonly store: AgentStateStore,
    private readonly ptyManager: TerminalSessions | undefined,
  ) {
    this.load();
  }

  get busy(): { kind: string; calls: number } | null {
    const kind = this.runs.meeting ? 'meeting' : this.runs.chat ? 'chat' : null;
    return kind ? { kind, calls: this.runs[kind]!.calls } : null;
  }

  get meetingBusy(): boolean {
    return !!this.runs.meeting;
  }

  // ── Persistence ──────────────────────────────────────────────

  private file(): string {
    return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
  }

  private load(): void {
    try {
      const data = JSON.parse(fs.readFileSync(this.file(), 'utf-8')) as Persisted;
      for (const key of Object.keys(DEFAULT_CHAT_SETTINGS) as Array<keyof ChatSettings>) {
        const v = clampSetting(key, data.settings?.[key]);
        if (v !== null) this.settings[key] = v;
      }
      if (Array.isArray(data.log)) this.log = data.log.slice(-MAX_LOG);
      this.memoryFrom = typeof data.memoryFrom === 'number' ? data.memoryFrom : 0;
      this.nextId = (this.log[this.log.length - 1]?.id ?? 0) + 1;
    } catch {
      /* fresh start */
    }
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file(), {
        settings: this.settings,
        log: this.log.slice(-MAX_LOG),
        memoryFrom: this.memoryFrom,
      });
    } catch (err) {
      console.error('[Pixel Agents] AI Office chat save failed:', err);
    }
  }

  private add(
    from: string,
    text: string,
    kind: ChatEntry['kind'],
    staffId?: string,
    project?: string,
  ): ChatEntry {
    const entry: ChatEntry = {
      id: this.nextId++,
      at: Date.now(),
      from,
      text,
      kind,
      ...(staffId ? { staffId } : {}),
      ...(project ? { project } : {}),
    };
    this.log.push(entry);
    if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG);
    this.save();
    return entry;
  }

  setSettings(patch: Partial<Record<keyof ChatSettings, unknown>>): void {
    for (const key of Object.keys(DEFAULT_CHAT_SETTINGS) as Array<keyof ChatSettings>) {
      if (patch[key] === undefined) continue;
      const v = clampSetting(key, patch[key]);
      if (v !== null) this.settings[key] = v;
    }
    this.save();
  }

  // ── The office characters ───────────────────────────────────

  private fire(member: ApiStaffMember, hookEventName: string, tool?: { name: string; text: string }): void {
    if (this.roster.agentIdOf(member.id) === undefined) return;
    this.runtime.handleHookEvent(API_STAFF_PROVIDER_ID, {
      session_id: `api-${member.id}`,
      hook_event_name: hookEventName,
      ...(tool ? { tool_name: tool.name, tool_input: { text: tool.text } } : {}),
    });
  }

  private showThinking(member: ApiStaffMember): void {
    this.clearBubble(member);
    this.fire(member, 'PreToolUse', { name: 'Think', text: 'Tänker…' });
  }

  private showSaying(member: ApiStaffMember, text: string): void {
    this.fire(member, 'PostToolUse');
    const short = text.replace(/\s+/g, ' ').trim();
    const bubble = short.length > BUBBLE_CHARS ? short.slice(0, BUBBLE_CHARS) + '…' : short;
    this.fire(member, 'PreToolUse', { name: 'Say', text: `"${bubble}"` });
    this.bubbleTimers.set(
      member.id,
      setTimeout(() => this.quiet(member), BUBBLE_MS),
    );
  }

  private clearBubble(member: ApiStaffMember): void {
    const t = this.bubbleTimers.get(member.id);
    if (t) clearTimeout(t);
    this.bubbleTimers.delete(member.id);
  }

  private quiet(member: ApiStaffMember): void {
    this.clearBubble(member);
    this.fire(member, 'PostToolUse');
    this.fire(member, 'Stop');
  }

  // ── Talking ─────────────────────────────────────────────────

  /** Chat employees who can answer (have a key and a character). */
  participants(): ApiStaffMember[] {
    return loadStaff().filter((m) => targetFor(m) !== null && this.roster.agentIdOf(m.id) !== undefined);
  }

  private transcript(kinds: ChatEntry['kind'][]): string {
    const lines = this.log
      .filter((e) => e.id >= this.memoryFrom && kinds.includes(e.kind))
      .slice(-CONTEXT_LINES)
      .map((e) => `${e.from}: ${e.text}`);
    return lines.join('\n');
  }

  private systemPrompt(member: ApiStaffMember, team: ApiStaffMember[], extra: string): string {
    const others = team
      .filter((m) => m.id !== member.id)
      .map((m) => (m.role ? `${m.name} (${m.role})` : m.name));
    return [
      `Du är ${member.name}${member.role ? `, ${member.role}` : ''}, anställd på AI Office:`,
      'ett litet företag där användaren är VD och fattar alla beslut.',
      others.length ? `Kollegor: ${others.join(', ')}.` : '',
      'Det finns också kodare (Claude Code, Codex, Freebuff) som skriver koden när VD godkänt en idé.',
      extra,
      'Svara på svenska. Skriv bara ditt eget svar, utan ditt namn först.',
    ]
      .filter(Boolean)
      .join(' ');
  }

  /** One model call, with the character thinking then speaking. Counts against the cap. */
  private async speak(
    member: ApiStaffMember,
    messages: ChatMessage[],
    run: { calls: number; abort: AbortController },
    maxTokens = 400,
    errorIn: { kind: ChatEntry['kind']; staffId?: string; project?: string } = { kind: 'system' },
  ): Promise<string | null> {
    if (run.calls >= this.settings.maxCalls) return null;
    const target = targetFor(member);
    if (!target) return null;
    run.calls++;
    this.showThinking(member);
    try {
      const reply = await chatCompletion(target, messages, { signal: run.abort.signal, maxTokens });
      if (run.abort.signal.aborted) return null;
      this.showSaying(member, reply);
      return reply;
    } catch (err) {
      this.quiet(member);
      if (run.abort.signal.aborted) return null;
      this.add(
        'System',
        `${member.name} kunde inte svara: ${err instanceof Error ? err.message : String(err)}`,
        errorIn.kind,
        errorIn.staffId,
        errorIn.project,
      );
      return null;
    }
  }

  private startRun(kind: 'chat' | 'meeting'): { calls: number; abort: AbortController } | null {
    if (this.runs[kind]) return null;
    const run = { calls: 0, abort: new AbortController() };
    this.runs[kind] = run;
    return run;
  }

  private endRun(run: { calls: number; abort: AbortController }, stoppedByCap: boolean): void {
    if (stoppedByCap) {
      const inMeeting = this.runs.meeting?.abort === run.abort;
      this.add(
        'System',
        `Gränsen på ${this.settings.maxCalls} anrop nåddes – AI:erna pausar. Ändra med /maxanrop.`,
        inMeeting ? 'meeting' : 'system',
      );
    }
    for (const kind of ['chat', 'meeting'] as const) {
      if (this.runs[kind]?.abort === run.abort) delete this.runs[kind];
    }
  }

  /** Handle a slash command. Returns true when the text was one. */
  private command(text: string): boolean {
    const m = /^\/(\S+)\s*(.*)$/.exec(text.trim());
    if (!m) return false;
    const [, cmd, arg] = m;
    const keys: Record<string, keyof ChatSettings> = {
      rundor: 'chatRounds',
      'mötesrundor': 'conferenceRounds',
      'idéer': 'ideasMax',
      ideer: 'ideasMax',
      maxanrop: 'maxCalls',
    };
    const key = keys[cmd.toLowerCase()];
    if (key) {
      this.setSettings({ [key]: arg });
      this.add('System', `${cmd} = ${this.settings[key]}`, 'system');
      return true;
    }
    if (cmd.toLowerCase() === 'nollställ' || cmd.toLowerCase() === 'nollstall') {
      this.reset();
      return true;
    }
    this.add(
      'System',
      'Kommandon: /rundor N, /mötesrundor N, /idéer N, /maxanrop N, /nollställ',
      'system',
    );
    return true;
  }

  // ── Project chat ────────────────────────────────────────────

  /** The project's chat: what was asked, what the coders reported. */
  projectLog(project: string, max = 120): ChatEntry[] {
    const born = projectBirth(project);
    return this.log
      .filter((e) => e.kind === 'project' && e.project === project && e.at >= born)
      .slice(-max);
  }

  /** A line in a project's chat from the office (a coder's report, a note). */
  projectNote(project: string, from: string, text: string, staffId?: string): void {
    this.add(from, text.slice(0, 6000), 'project', staffId, project);
  }

  /** Chat AIs writing an answer in a project's chat right now (for the "who is thinking" line). */
  private thinking = new Map<string, Set<string>>();
  private markThinking(project: string, name: string, on: boolean): void {
    const set = this.thinking.get(project) ?? new Set<string>();
    if (on) set.add(name);
    else set.delete(name);
    if (set.size) this.thinking.set(project, set);
    else this.thinking.delete(project);
  }
  projectThinking(project: string): string[] {
    return [...(this.thinking.get(project) ?? [])];
  }

  projectBusy(project: string): boolean {
    return this.dms.has(`proj:${project}`);
  }

  /**
   * The VD writes in a project's chat; the chat AIs named (or the project's
   * whole chat team) answer once each, reading the project's chat and brief.
   */
  projectSay(
    project: string,
    projectName: string,
    text: string,
    answerers: ApiStaffMember[],
    brief: string,
    /** Who says `text`: the VD (default), or the office ("the coders answered – react"). */
    opts: { from?: 'VD' | 'System'; coders?: string[]; stage?: string } = {},
  ): { ok: boolean; error?: string } {
    const clean = text.trim().slice(0, 4000);
    if (!clean) return { ok: false, error: 'tomt meddelande' };
    const key = `proj:${project}`;
    this.add(opts.from ?? 'VD', clean, 'project', undefined, project);
    if (answerers.length === 0) return { ok: true };
    if (this.dms.has(key)) return { ok: true }; // they read it on their next turn
    const abort = new AbortController();
    this.dms.set(key, abort);
    const run = { calls: 0, abort };
    void (async () => {
      try {
        // Who said what in this run: a member speaks again only after someone
        // else said something new, and never the same thing twice.
        const said = new Map<string, string[]>();
        let lastSpeaker: string | undefined;
        for (let round = 0; round < this.settings.chatRounds; round++) {
        let spoke = false;
        for (const member of answerers) {
          if (abort.signal.aborted || run.calls >= this.settings.maxCalls) return;
          if (round > 0 && (lastSpeaker === undefined || lastSpeaker === member.id)) continue;
          const history = this.log
            .filter((e) => e.id >= this.memoryFrom && e.kind === 'project' && e.project === project && e.at >= projectBirth(project))
            .slice(-CONTEXT_LINES)
            .map((e) => `${e.from}: ${e.text}`)
            .join('\n');
          this.markThinking(project, member.name, true);
          const reply = await this.speak(
            member,
            [
              {
                role: 'system',
                content: this.systemPrompt(
                  member,
                  answerers,
                  `Ni är i projektchatten för projektet "${projectName}". Där syns VD:s meddelanden och kodarnas rapporter (vad som är gjort). ` +
                    'Ni är ett team: kom med idéer och förbättringar, bygg vidare på varandra och säg ifrån när något är en dålig idé. Kort och konkret. ' +
                    (round > 0 ? 'Det här är en ny runda: reagera på vad kollegorna just sa – håll med, bygg vidare eller ifrågasätt. ' : '') +
                    (opts.stage
                      ? `${opts.stage} `
                      : 'När ni är överens om vad som ska byggas: säg till VD att trycka "📝 Kod-prompt" (en liten uppgift till en kodare) eller "🚀 Bygg" (större, i flera delar med autopiloten). Skriv bara kodarnas namn utan projektändelse, t.ex. @Copilot, inte @Copilot-stardew. ') +
                    'Svara konkret om projektet. Vill du att en kodare ska göra något: föreslå det för VD, som skickar det med @Namn (använd kodarnas namn exakt som de står i chatten). ' +
                    'UPPREPA INTE DIG SJÄLV: har du redan sagt något, säg det inte igen och räkna aldrig hur många gånger något sagts. Frågar VD igen eller säger emot: ta det på allvar och svara på ett nytt sätt – förklara, föreslå något annat eller fråga vad VD menar. VD bestämmer, inte ni. ' +
                    'Var ärlig om vad ni inte vet (ni ser inte filerna på datorn, bara chatten och kodarnas rapporter) – säg det en gång och gissa inte. ' +
                    'Har du inget nytt att tillföra (du skulle bara hålla med): svara bara PASS.' +
                    (opts.coders?.length && !opts.stage
                      ? ` Kodarna ${opts.coders.join(', ')} är med i samtalet: de läser koden i projektmappen och svarar här efter en stund. Ställ gärna frågor till dem, bygg vidare på deras förslag, och när ni är överens: be VD trycka "💡 Lägg in i autopiloten".`
                      : '') +
                    (brief ? `\n\nProjektbrief:\n${brief.slice(0, 3000)}` : ''),
                ),
              },
              { role: 'user', content: `Projektchatten:\n${history}\n\nSkriv ditt svar som ${member.name}.` },
            ],
            run,
            900,
            { kind: 'project', project },
          );
          this.markThinking(project, member.name, false);
          // "PASS": nothing new to add — no echo of what a colleague just said.
          if (reply && !/^\W*pass\W*$/i.test(reply.replace(/\*\*[^*]+\*\*:?/g, '').trim())) {
            const mine = said.get(member.id) ?? [];
            if (mine.some((earlier) => sameGist(earlier, reply))) continue; // the same answer again
            said.set(member.id, [...mine, reply]);
            this.add(member.name, reply, 'project', member.id, project);
            lastSpeaker = member.id;
            spoke = true;
          }
        }
        if (!spoke) break; // everyone passed: the conversation is over
        }
      } finally {
        this.thinking.delete(project);
        if (this.dms.get(key) === abort) this.dms.delete(key);
      }
    })();
    return { ok: true };
  }

  /** True while a private chat with this employee waits on an answer. */
  dmBusy(staffId: string): boolean {
    return this.dms.has(staffId);
  }

  /** The VD writes to one employee alone; the others never see it. */
  dm(staffId: string, text: string): { ok: boolean; error?: string } {
    const clean = text.trim().slice(0, 4000);
    if (!clean) return { ok: false, error: 'tomt meddelande' };
    const member = this.participants().find((m) => m.id === staffId);
    if (!member) return { ok: false, error: 'den här AI:n kan inte chatta (saknar nyckel eller sitter inte i kontoret)' };
    if (this.dms.has(staffId)) return { ok: false, error: `${member.name} svarar redan – vänta lite` };
    this.add('VD', clean, 'dm', staffId);
    const abort = new AbortController();
    this.dms.set(staffId, abort);
    void (async () => {
      try {
        const history = this.log
          .filter((e) => e.id >= this.memoryFrom && e.kind === 'dm' && e.staffId === staffId && e.from !== 'System')
          .slice(-CONTEXT_LINES)
          .map((e): ChatMessage => ({ role: e.from === 'VD' ? 'user' : 'assistant', content: e.text }));
        const reply = await this.speak(
          member,
          [
            {
              role: 'system',
              content: this.systemPrompt(
                member,
                [member],
                'Det här är en privat chatt mellan dig och VD – kollegorna ser den inte. Svara hjälpsamt och så långt som frågan kräver.',
              ),
            },
            ...history,
          ],
          { calls: 0, abort },
          1500,
          { kind: 'dm', staffId },
        );
        if (reply) this.add(member.name, reply, 'dm', member.id);
      } finally {
        if (this.dms.get(staffId) === abort) this.dms.delete(staffId);
      }
    })();
    return { ok: true };
  }

  /**
   * One question to one employee outside the chats (a code review): the
   * character thinks and speaks as usual; Nollställ stops it.
   */
  async ask(
    staffId: string,
    system: string,
    user: string,
    opts: { timeoutMs?: number } = {},
  ): Promise<{ text?: string; error?: string }> {
    const member = this.participants().find((m) => m.id === staffId);
    if (!member) return { error: 'den här AI:n kan inte svara (saknar nyckel eller sitter inte i kontoret)' };
    const key = `ask:${staffId}`;
    if (this.dms.has(key)) return { error: `${member.name} är redan upptagen med en granskning` };
    const abort = new AbortController();
    this.dms.set(key, abort);
    try {
      const target = targetFor(member);
      if (!target) return { error: 'ingen nyckel' };
      this.showThinking(member);
      const text = await chatCompletion(
        target,
        [
          { role: 'system', content: this.systemPrompt(member, [member], system) },
          { role: 'user', content: user },
        ],
        { signal: abort.signal, maxTokens: 2500, timeoutMs: opts.timeoutMs },
      );
      this.showSaying(member, text);
      return { text };
    } catch (err) {
      this.quiet(member);
      return { error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (this.dms.get(key) === abort) this.dms.delete(key);
    }
  }

  /** The VD writes in the group chat. Answers arrive in the log as they come. */
  post(text: string): { ok: boolean; error?: string } {
    const clean = text.trim().slice(0, 4000);
    if (!clean) return { ok: false, error: 'tomt meddelande' };
    if (clean.startsWith('/')) {
      this.command(clean);
      return { ok: true };
    }
    this.add('VD', clean, 'chat');
    const team = this.participants();
    if (team.length === 0) {
      this.add('System', 'Ingen i chatten ännu – anställ en AI med API-nyckel under Personal.', 'system');
      return { ok: true };
    }
    // "@Namn ..." talks to one employee only.
    const mention = /^@(\S+)/.exec(clean)?.[1]?.toLowerCase();
    const addressed = mention ? team.filter((m) => m.name.toLowerCase().startsWith(mention)) : [];
    const speakers = addressed.length ? addressed : team;
    const run = this.startRun('chat');
    if (!run) {
      this.add('System', 'AI:erna pratar redan – vänta eller tryck Nollställ.', 'system');
      return { ok: true };
    }
    void this.chatRounds(speakers, team, run);
    return { ok: true };
  }

  private async chatRounds(
    speakers: ApiStaffMember[],
    team: ApiStaffMember[],
    run: { calls: number; abort: AbortController },
  ): Promise<void> {
    let capped = false;
    try {
      for (let round = 0; round < this.settings.chatRounds; round++) {
        for (const member of speakers) {
          if (run.abort.signal.aborted) return;
          if (run.calls >= this.settings.maxCalls) {
            capped = true;
            return;
          }
          const extra =
            round === 0
              ? 'Ni är i gruppchatten. Svara kort och personligt (högst 3 meningar) om inte VD ber om mer.'
              : 'Reagera kort på vad kollegorna just sa – håll med, bygg vidare eller ifrågasätt (högst 2 meningar).';
          const reply = await this.speak(
            member,
            [
              { role: 'system', content: this.systemPrompt(member, team, extra) },
              { role: 'user', content: `Gruppchatten hittills:\n${this.transcript(['chat'])}\n\nSkriv nu ditt svar som ${member.name}.` },
            ],
            run,
          );
          if (reply) this.add(member.name, reply, 'chat', member.id);
        }
      }
    } finally {
      this.endRun(run, capped);
    }
  }

  /** Start a meeting in the conference room. */
  startMeeting(topic: string, staffIds?: string[]): { ok: boolean; error?: string } {
    const clean = topic.trim().slice(0, 2000);
    if (!clean) return { ok: false, error: 'skriv vad mötet gäller' };
    let team = this.participants();
    if (staffIds?.length) team = team.filter((m) => staffIds.includes(m.id));
    if (team.length === 0) return { ok: false, error: 'ingen AI med API-nyckel att bjuda in' };
    const run = this.startRun('meeting');
    if (!run) return { ok: false, error: 'ett möte pågår redan – skriv i mötet eller tryck Nollställ' };
    const start = this.add('VD', `Möte: ${clean}`, 'meeting');
    this.meeting = { topic: clean, status: 'running', ideas: [], team: team.map((m) => m.id), startId: start.id };
    void this.meetingRounds(team, run, this.settings.conferenceRounds);
    return { ok: true };
  }

  /**
   * The VD speaks in the meeting. While it runs, the AIs read it on their
   * next turn; after it ended, they answer one round and new minutes follow.
   */
  meetingSay(text: string): { ok: boolean; error?: string } {
    const clean = text.trim().slice(0, 4000);
    if (!clean) return { ok: false, error: 'tomt meddelande' };
    if (!this.meeting) return { ok: false, error: 'inget möte – starta ett först' };
    this.add('VD', clean, 'meeting');
    if (this.runs.meeting) return { ok: true };
    const ids = this.meeting.team ?? [];
    const team = this.participants().filter((m) => ids.length === 0 || ids.includes(m.id));
    if (team.length === 0) return { ok: false, error: 'ingen från mötet kan svara just nu' };
    const run = this.startRun('meeting');
    if (!run) return { ok: true };
    this.meeting = { ...this.meeting, status: 'running', ideas: [] };
    void this.meetingRounds(team, run, 1);
    return { ok: true };
  }

  private async meetingRounds(
    team: ApiStaffMember[],
    run: { calls: number; abort: AbortController },
    rounds: number,
  ): Promise<void> {
    let capped = false;
    const topic = this.meeting?.topic ?? '';
    const where = { kind: 'meeting' as const };
    try {
      for (let round = 0; round < rounds; round++) {
        for (const member of team) {
          if (run.abort.signal.aborted) return;
          if (run.calls >= this.settings.maxCalls) {
            capped = true;
            break;
          }
          const extra = `Ni sitter i konferensrummet. Mötet gäller: "${topic}". Runda ${round + 1} av ${rounds}. Kom med konkreta förslag, bygg vidare på eller ifrågasätt kollegornas. Svara på det VD senast sa om VD har sagt något. Högst 4 meningar.`;
          const reply = await this.speak(
            member,
            [
              { role: 'system', content: this.systemPrompt(member, team, extra) },
              { role: 'user', content: `Mötet hittills:\n${this.meetingTranscript()}\n\nDin tur, ${member.name}.` },
            ],
            run,
            400,
            where,
          );
          if (reply) this.add(member.name, reply, 'meeting', member.id);
        }
        if (capped) break;
      }
      if (run.abort.signal.aborted) return;
      // The first participant writes the minutes: the ideas to decide on.
      const secretary = team[0];
      const summary = await this.speak(
        secretary,
        [
          {
            role: 'system',
            content: `Du är ${secretary.name} och skriver protokoll. Svara ENDAST med JSON: {"ideas":[{"title":"kort titel","detail":"en eller två meningar"}]}. Högst ${this.settings.ideasMax} idéer, på svenska.`,
          },
          { role: 'user', content: `Mötet gällde: "${topic}"\n\n${this.meetingTranscript()}\n\nSammanfatta till konkreta idéer för VD att godkänna.` },
        ],
        // Room for the minutes even when the rounds used the cap.
        { calls: Math.min(run.calls, this.settings.maxCalls - 1), abort: run.abort },
        900,
        where,
      );
      if (run.abort.signal.aborted || !this.meeting) return;
      const ideas = summary ? parseIdeas(summary, this.settings.ideasMax) : [];
      this.meeting = { ...this.meeting, topic, status: 'decide', ideas };
      this.add(
        'System',
        ideas.length
          ? `Mötet är klart: ${ideas.length} förslag väntar på ditt beslut – längst ner.`
          : 'Mötet är klart men gav inga förslag.',
        'meeting',
      );
    } finally {
      this.endRun(run, capped);
    }
  }

  private meetingTranscript(): string {
    const from = this.meeting?.startId ?? 0;
    return this.log
      .filter((e) => e.kind === 'meeting' && e.id >= Math.max(from, this.memoryFrom) && e.from !== 'System')
      .slice(-CONTEXT_LINES)
      .map((e) => `${e.from}: ${e.text}`)
      .join('\n');
  }

  /** The VD's decision on the meeting's ideas (indexes into meeting.ideas). */
  decide(approved: number[]): MeetingIdea[] {
    if (!this.meeting || this.meeting.status !== 'decide') return [];
    const ideas = this.meeting.ideas;
    const yes = ideas.filter((_, i) => approved.includes(i));
    const no = ideas.filter((_, i) => !approved.includes(i));
    this.add(
      'VD',
      [
        yes.length ? `Godkänt: ${yes.map((i) => i.title).join('; ')}.` : '',
        no.length ? `Nej till: ${no.map((i) => i.title).join('; ')}.` : '',
      ]
        .filter(Boolean)
        .join(' ') || 'Inget beslut.',
      'meeting',
    );
    this.meeting = { ...this.meeting, status: 'done' };
    return yes;
  }

  /**
   * A manager (chat employee) splits a task among the people below it. One
   * model call; counts as a chat run (the cap and Nollställ apply). Returns
   * who gets what, by name; the caller turns that into board tasks.
   */
  async delegate(
    manager: ApiStaffMember,
    task: string,
    subordinates: string[],
  ): Promise<{ assignments: Array<{ to: string; task: string }>; error?: string }> {
    if (subordinates.length === 0) return { assignments: [], error: 'ingen under i organisationen' };
    const run = this.startRun('chat');
    if (!run) return { assignments: [], error: 'AI:erna är upptagna – vänta eller tryck Nollställ' };
    try {
      const team = this.participants();
      const reply = await this.speak(
        manager,
        [
          {
            role: 'system',
            content:
              this.systemPrompt(
                manager,
                team,
                `Du är chef i projektet och fördelar arbete till de som sitter under dig: ${subordinates.join(', ')}. ` +
                  'Dela upp uppgiften i tydliga, konkreta jobb. Svara ENDAST med JSON: ' +
                  '{"assignments":[{"to":"namn","task":"tydlig instruktion"}]}. Använd bara namnen i listan, högst ett jobb per person.',
              ),
          },
          { role: 'user', content: `Uppgift från VD: ${task}` },
        ],
        run,
        900,
      );
      if (!reply) return { assignments: [], error: 'chefen svarade inte' };
      const start = reply.indexOf('{');
      const end = reply.lastIndexOf('}');
      let raw: unknown = null;
      try {
        raw = start >= 0 && end > start ? JSON.parse(reply.slice(start, end + 1)) : null;
      } catch {
        raw = null;
      }
      const list = (raw as { assignments?: unknown } | null)?.assignments;
      const byName = new Map(subordinates.map((n) => [n.toLowerCase(), n]));
      const assignments = Array.isArray(list)
        ? list
            .map((a) => a as { to?: unknown; task?: unknown })
            .filter((a) => typeof a.to === 'string' && typeof a.task === 'string')
            .map((a) => ({ to: byName.get((a.to as string).trim().toLowerCase()), task: (a.task as string).trim().slice(0, 2000) }))
            .filter((a): a is { to: string; task: string } => !!a.to && !!a.task)
        : [];
      for (const a of assignments) this.add(manager.name, `→ ${a.to}: ${a.task}`, 'chat', manager.id);
      if (assignments.length === 0) {
        this.add('System', `${manager.name} kunde inte fördela uppgiften.`, 'system');
      }
      return { assignments };
    } finally {
      this.endRun(run, false);
    }
  }

  /** Stop everyone: abort the run, forget the conversation, interrupt terminals. */
  reset(): void {
    for (const run of Object.values(this.runs)) run?.abort.abort();
    this.runs = {};
    for (const a of this.dms.values()) a.abort();
    this.dms.clear();
    for (const member of loadStaff()) this.quiet(member);
    let interrupted = 0;
    if (this.ptyManager) {
      for (const [id, agent] of this.store) {
        // Freebuff: Esc ENDS its paid session (time-based), it doesn't just
        // stop the turn — so Nollställ leaves it alone.
        if (agent.providerId && NO_ESC_PROVIDERS.has(agent.providerId)) continue;
        const session = this.ptyManager.get(id);
        if (session && !session.hasExited) {
          session.write('\x1b'); // Esc: Claude Code and most agent TUIs stop the current turn
          interrupted++;
        }
      }
    }
    this.meeting = null;
    this.memoryFrom = this.nextId;
    this.add(
      'System',
      `Nollställt: allt prat stoppat och AI:erna har glömt samtalet${interrupted ? `, ${interrupted} terminal(er) avbrutna` : ''}.`,
      'system',
    );
  }
}
