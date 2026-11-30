/**
 * The chef's check: every few minutes (the VD's choice), one chat AI looks
 * over each project that has something going on — its chat, its jobs, the
 * autopilot, its coders — and writes a short status report in the project
 * chat: done, in progress, stuck, and suggested next steps for the VD to
 * approve. The chef sends no work itself.
 *
 * Settings in ~/.pixel-agents/ai-office-chef.json.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentStateStore } from '../agentStateStore.js';
import { SERVER_JSON_DIR } from '../constants.js';
import { listDirectories } from '../directories.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';
import type { AutopilotState } from './autopilot.js';
import { type ChatEntry, projectBirth } from './chat.js';
import type { Job } from './jobs.js';

const FILE = 'ai-office-chef.json';
const TICK_MS = 60_000;
/** A job running or waiting this long is flagged as possibly stuck. */
const STUCK_RUNNING_MS = 20 * 60_000;
const STUCK_QUEUED_MS = 15 * 60_000;
export const CHEF_INTERVALS = [0, 15, 30, 60];

export interface ChefSettings {
  /** The chat AI acting as chef (staff id); empty = the first named Nvidia, else the first. */
  staffId: string;
  /** Minutes between checks; 0 = off. */
  minutes: number;
  lastRun: number;
}

export interface ChefDeps {
  store: AgentStateStore;
  chatAis: () => Array<{ id: string; name: string }>;
  ask: (staffId: string, system: string, user: string) => Promise<{ text?: string; error?: string }>;
  note: (project: string, from: string, text: string) => void;
  projectLog: (project: string) => ChatEntry[];
  jobs: () => Record<string, Job>;
  autopilot: (project: string) => AutopilotState | null;
}

function file(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
}

export class Chef {
  settings: ChefSettings = { staffId: '', minutes: 15, lastRun: 0 };
  private running = false;
  private timer: ReturnType<typeof setInterval>;

  constructor(private readonly deps: ChefDeps) {
    try {
      const raw = JSON.parse(fs.readFileSync(file(), 'utf-8')) as Partial<ChefSettings>;
      if (typeof raw.staffId === 'string') this.settings.staffId = raw.staffId;
      if (typeof raw.minutes === 'number' && CHEF_INTERVALS.includes(raw.minutes)) this.settings.minutes = raw.minutes;
      if (typeof raw.lastRun === 'number') this.settings.lastRun = raw.lastRun;
    } catch {
      /* defaults */
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    clearInterval(this.timer);
  }

  private save(): void {
    try {
      writeJsonAtomic(file(), this.settings);
    } catch {
      /* best effort */
    }
  }

  set(patch: { staffId?: unknown; minutes?: unknown }): void {
    if (typeof patch.staffId === 'string') this.settings.staffId = patch.staffId.slice(0, 64);
    if (typeof patch.minutes === 'number' && CHEF_INTERVALS.includes(patch.minutes)) this.settings.minutes = patch.minutes;
    this.save();
  }

  /** The chef now: the chosen one if it can answer, else Nvidia, else the first chat AI. */
  chef(): { id: string; name: string } | undefined {
    const all = this.deps.chatAis();
    return (
      all.find((m) => m.id === this.settings.staffId) ??
      all.find((m) => /nvidia/i.test(m.name)) ??
      all[0]
    );
  }

  private async tick(): Promise<void> {
    const { minutes, lastRun } = this.settings;
    if (!minutes || this.running || Date.now() - lastRun < minutes * 60_000) return;
    await this.run();
  }

  /** Check every project with something going on since the last check (or the one named). */
  async run(only?: string): Promise<{ checked: string[]; error?: string }> {
    if (this.running) return { checked: [], error: 'chefen kollar redan' };
    const chef = this.chef();
    if (!chef) return { checked: [], error: 'ingen chatt-AI kan vara chef' };
    this.running = true;
    const since = this.settings.lastRun;
    this.settings.lastRun = Date.now();
    this.save();
    const checked: string[] = [];
    try {
      for (const d of listDirectories([])) {
        if (only && d.path !== only) continue;
        const report = this.facts(d.path, since);
        if (!only && !report.active) continue;
        const answer = await this.deps.ask(
          chef.id,
          'Du är chef på AI-kontoret och kollar läget i ett projekt åt VD. Skriv en KORT lägesrapport på svenska med rubrikerna ' +
            '"Klart", "Pågår", "Fastnat" och "Förslag" (högst 3 konkreta nästa steg som VD kan godkänna, t.ex. "@Claude fixa X" eller "starta Autopilot med …"). ' +
            'Bara det som faktiskt står i underlaget – hitta inte på. Flagga kodare som stått stilla länge eller uppgifter som inte fått svar. Ingen hälsningsfras.',
          `Projekt: ${d.name}\n\n${report.text}`,
        );
        if (answer.text) {
          this.deps.note(d.path, chef.name, `Lägesrapport:\n${answer.text}`);
          checked.push(d.name);
        } else {
          this.deps.note(d.path, 'System', `Chefen (${chef.name}) kunde inte kolla läget: ${answer.error ?? 'inget svar'}`);
        }
      }
    } finally {
      this.running = false;
    }
    return { checked };
  }

  /** What the chef reads about a project, and whether anything happened since `since`. */
  private facts(project: string, since: number): { active: boolean; text: string } {
    const now = Date.now();
    const mins = (t: number) => `${Math.max(0, Math.round((now - t) / 60000))} min`;
    const born = projectBirth(project);
    const jobs = Object.values(this.deps.jobs()).filter((j) => j.project === project && j.sentAt >= born);
    const open = jobs.filter((j) => j.status === 'running' || j.status === 'queued');
    const recentJobs = jobs.filter((j) => (j.finishedAt ?? j.sentAt) > since);
    const log = this.deps.projectLog(project);
    const fresh = log.filter((e) => e.at > since && !e.text.startsWith('Lägesrapport'));
    const auto = this.deps.autopilot(project);
    const autoBusy = !!auto && ['planning', 'approve', 'building'].includes(auto.status);
    const active = open.length > 0 || fresh.length > 0 || autoBusy || recentJobs.length > 0;

    const lines: string[] = [];
    if (auto) {
      lines.push(`Autopilot (${auto.status}): ${auto.goal}`);
      for (const p of auto.parts) lines.push(`  Del ${p.id} "${p.title}" – ${p.coder}: ${p.status}${p.fixes ? `, ${p.fixes} rättningar` : ''}`);
    }
    if (open.length) {
      lines.push('Pågående uppgifter:');
      for (const j of open) {
        const agent = this.deps.store.get(j.agentId);
        const who = agent?.agentName ?? `kodare #${j.agentId}`;
        const age = now - j.sentAt;
        const stuck =
          (j.status === 'running' && age > STUCK_RUNNING_MS) || (j.status === 'queued' && age > STUCK_QUEUED_MS)
            ? ' ⚠ MÖJLIGEN FAST'
            : '';
        lines.push(
          `  ${who}: "${j.title}" – ${j.status === 'queued' ? 'i kö' : j.sawWorking ? 'jobbar' : 'har inte börjat'} sedan ${mins(j.sentAt)}${agent ? `, status nu: ${agent.turnActive ? 'arbetar' : 'stilla'}` : ', kodaren finns inte längre'}${stuck}`,
        );
      }
    }
    const done = recentJobs.filter((j) => j.status === 'done' || j.status === 'undone');
    if (done.length) {
      lines.push('Klart sedan förra kollen:');
      for (const j of done) {
        lines.push(
          `  "${j.title}"${j.empty ? ' – INGA filer ändrades' : j.files ? ` – ${j.files.split('\n').pop()}` : ''}${j.review ? ` – granskning: ${/Fixa/i.test(j.review.text) ? 'fixa först' : 'godkänd'}` : ''}${j.status === 'undone' ? ' – ångrad' : ''}`,
        );
      }
    }
    if (fresh.length) {
      lines.push('Nytt i projektchatten:');
      for (const e of fresh.slice(-12)) lines.push(`  ${e.from}: ${e.text.replace(/\s+/g, ' ').slice(0, 300)}`);
    }
    if (!lines.length) lines.push('Inget har hänt sedan förra kollen.');
    return { active, text: lines.join('\n') };
  }
}
