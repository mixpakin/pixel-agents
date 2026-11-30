/**
 * AI Office jobs: what happens around a board task sent to a coder.
 *
 * - Before: the project folder is saved as a git snapshot, so the VD can undo
 *   whatever the coder does ("Ångra").
 * - The task is typed into the coder's terminal, with a pointer to the
 *   project's brief (PROJEKT.md) when there is one.
 * - After (the coder worked and stopped): a second snapshot, the changed files,
 *   and for Claude its last message — the report shown on the board card.
 *
 * Kept beside the board in ~/.pixel-agents/ai-office-jobs.json, keyed by task
 * id, so the page's whole-board saves never overwrite it.
 */

import { Terminal as HeadlessTerminal } from '@xterm/headless';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentStateStore } from '../agentStateStore.js';
import { SERVER_JSON_DIR } from '../constants.js';
import { listDirectories } from '../directories.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';
import type { TerminalSessions } from '../terminal/terminalSessions.js';
import { sendTaskToAgent } from '../whiteboard.js';

export interface JobReview {
  by: string;
  text: string;
  at: number;
}

export interface Job {
  taskId: string;
  agentId: number;
  title: string;
  project?: string;
  sentAt: number;
  status: 'running' | 'done' | 'undone';
  /** Commit before the coder started. */
  snapshot?: string;
  /** Commit after it stopped. */
  after?: string;
  /** Why there is no snapshot (no git, not a project folder). */
  gitNote?: string;
  sawWorking?: boolean;
  finishedAt?: number;
  /** The coder's last message (Claude), trimmed. */
  summary?: string;
  /** `git diff --stat` between the snapshots. */
  files?: string;
  review?: JobReview;
  /** Part of a coders' discussion (discussion.ts): no undo point, own report. */
  discussion?: boolean;
}

const FILE = 'ai-office-jobs.json';
const MAX_JOBS = 300;
const TICK_MS = 2000;
const SUMMARY_CHARS = 1500;
const DIFF_CHARS = 20000;
export const BRIEF_FILE = 'PROJEKT.md';

const GITIGNORE = ['node_modules/', '.godot/', '.import/', '*.log', ''].join('\n');

/** Run git in a folder; stdout, or throws with git's message. */
function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'user.name=AI Office', '-c', 'user.email=ai-office@localhost', '-c', 'core.autocrlf=false', ...args],
      { cwd, timeout: 60_000, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).toString().trim().slice(0, 300)));
        else resolve(stdout.toString());
      },
    );
  });
}

/** Save the folder's whole state as a commit (a repo is made on first use). */
export async function snapshot(dir: string, message: string): Promise<string> {
  if (!fs.existsSync(path.join(dir, '.git'))) {
    await git(dir, ['init', '-q']);
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, GITIGNORE);
  }
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '--allow-empty', '--no-verify', '-m', message.slice(0, 200)]);
  return (await git(dir, ['rev-parse', 'HEAD'])).trim();
}

/** A project folder the office knows (one of the Directories), or undefined. */
export function knownProject(project: unknown): string | undefined {
  if (typeof project !== 'string' || !project) return undefined;
  const want = path.resolve(project).toLowerCase();
  const hit = listDirectories([]).find((d) => path.resolve(d.path).toLowerCase() === want);
  return hit && fs.existsSync(hit.path) ? hit.path : undefined;
}

export function readBrief(project: string): string {
  try {
    return fs.readFileSync(path.join(project, BRIEF_FILE), 'utf-8');
  } catch {
    return '';
  }
}

export function writeBrief(project: string, text: string): void {
  fs.writeFileSync(path.join(project, BRIEF_FILE), text.slice(0, 20000));
}

/** The last thing a Claude session said after `since`, from its transcript. */
export function lastAssistantText(jsonlFile: string | undefined, since: number): string | undefined {
  if (!jsonlFile) return undefined;
  let text = '';
  try {
    const size = fs.statSync(jsonlFile).size;
    const start = Math.max(0, size - 512 * 1024);
    const fd = fs.openSync(jsonlFile, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    text = buf.toString('utf-8');
  } catch {
    return undefined;
  }
  const lines = text.split('\n').reverse();
  for (const line of lines) {
    if (!line.includes('"assistant"')) continue;
    try {
      const rec = JSON.parse(line) as {
        type?: string;
        isSidechain?: boolean;
        timestamp?: string;
        message?: { content?: unknown };
      };
      if (rec.type !== 'assistant' || rec.isSidechain) continue;
      if (rec.timestamp && Date.parse(rec.timestamp) < since) return undefined;
      const content = rec.message?.content;
      const parts = Array.isArray(content)
        ? content
            .map((c) => (c && typeof c === 'object' && (c as { type?: string }).type === 'text' ? (c as { text?: string }).text ?? '' : ''))
            .filter(Boolean)
        : typeof content === 'string'
          ? [content]
          : [];
      const said = parts.join('\n').trim();
      if (said) return said.length > SUMMARY_CHARS ? said.slice(0, SUMMARY_CHARS) + '…' : said;
    } catch {
      /* a partial line */
    }
  }
  return undefined;
}

export class JobTracker {
  private jobs: Record<string, Job> = {};
  private timer: ReturnType<typeof setInterval>;
  private finishing = new Set<string>();

  constructor(
    private readonly store: AgentStateStore,
    private readonly ptyManager: TerminalSessions | undefined,
    /** A job just finished (its report is written). */
    private readonly onFinish?: (job: Job) => void,
  ) {
    this.load();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    clearInterval(this.timer);
  }

  private file(): string {
    return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
  }

  private load(): void {
    try {
      const data = JSON.parse(fs.readFileSync(this.file(), 'utf-8')) as unknown;
      if (data && typeof data === 'object' && !Array.isArray(data)) this.jobs = data as Record<string, Job>;
    } catch {
      /* none yet */
    }
  }

  private save(): void {
    const all = Object.values(this.jobs).sort((a, b) => b.sentAt - a.sentAt).slice(0, MAX_JOBS);
    this.jobs = Object.fromEntries(all.map((j) => [j.taskId, j]));
    try {
      writeJsonAtomic(this.file(), this.jobs);
    } catch (err) {
      console.error('[Pixel Agents] AI Office jobs save failed:', err);
    }
  }

  all(): Record<string, Job> {
    return this.jobs;
  }

  get(taskId: string): Job | undefined {
    return this.jobs[taskId];
  }

  /** Snapshot, then type the task into the coder's terminal. */
  async send(input: {
    taskId: string;
    agentId: number;
    title: string;
    text: string;
    project?: string;
    discussion?: boolean;
  }): Promise<{ sent: boolean; snapshot?: string; gitNote?: string }> {
    const session = this.ptyManager?.get(input.agentId);
    if (!session || session.hasExited) return { sent: false };
    const dir = knownProject(input.project);
    let snap: string | undefined;
    let gitNote: string | undefined;
    if (dir && input.discussion) {
      // Answers only: nothing to undo.
    } else if (dir) {
      try {
        snap = await snapshot(dir, `Före: ${input.title}`);
      } catch (err) {
        gitNote = `Ingen ångra-punkt (git: ${err instanceof Error ? err.message : String(err)})`;
      }
    } else {
      gitNote = 'Ingen ångra-punkt: uppgiften hör inte till ett projekt.';
    }
    // The coder's terminal may sit in another folder: name the project's own.
    const where = dir ? `Projektmapp: ${dir} – skapa och ändra filer bara där. ` : '';
    const brief =
      dir && readBrief(dir).trim() ? `Läs ${path.join(dir, BRIEF_FILE)} först (mål och teknik). ` : '';
    // The task first: CLIs title the conversation after the start of the prompt.
    const text = `${input.text} — (${where}${brief}När du är klar: skriv en kort sammanfattning av vad du gjorde.)`;
    const provider = this.store.get(input.agentId)?.providerId;
    const sent = sendTaskToAgent(this.ptyManager, input.agentId, text, {
      paste: provider === 'freebuff' || provider === 'copilot',
    });
    if (!sent) return { sent: false };
    this.jobs[input.taskId] = {
      taskId: input.taskId,
      agentId: input.agentId,
      title: input.title.slice(0, 500),
      ...(dir ? { project: dir } : {}),
      sentAt: Date.now(),
      status: 'running',
      ...(snap ? { snapshot: snap } : {}),
      ...(gitNote && !input.discussion ? { gitNote } : {}),
      ...(input.discussion ? { discussion: true } : {}),
    };
    this.save();
    return { sent: true, ...(snap ? { snapshot: snap } : {}), ...(gitNote ? { gitNote } : {}) };
  }

  private tick(): void {
    for (const job of Object.values(this.jobs)) {
      if (job.status !== 'running' || this.finishing.has(job.taskId)) continue;
      const agent = this.store.get(job.agentId);
      if (!agent) {
        void this.finish(job, 'Kodaren lämnade kontoret innan den blev klar.');
        continue;
      }
      if (agent.turnActive) {
        if (!job.sawWorking) {
          job.sawWorking = true;
          this.save();
        }
      } else if (job.sawWorking) {
        void this.finish(job);
      }
    }
  }

  /** The coder stopped: snapshot the result and write the report. */
  async finish(job: Job, note?: string): Promise<void> {
    this.finishing.add(job.taskId);
    try {
      const agent = this.store.get(job.agentId);
      const said =
        lastAssistantText(agent?.jsonlFile || undefined, job.sentAt) ??
        (await this.terminalExcerpt(job.agentId));
      if (said) job.summary = said;
      else if (note) job.summary = note;
      if (job.project && job.snapshot) {
        try {
          job.after = await snapshot(job.project, `Efter: ${job.title}`);
          const stat = (await git(job.project, ['diff', '--stat', job.snapshot, job.after])).trim();
          job.files = stat || 'Inga filer ändrades.';
        } catch (err) {
          job.files = `Kunde inte läsa ändringarna (${err instanceof Error ? err.message : String(err)})`;
        }
      }
      job.status = 'done';
      job.finishedAt = Date.now();
      this.save();
      try {
        this.onFinish?.(job);
      } catch (err) {
        console.error('[Pixel Agents] AI Office job report failed:', err);
      }
    } finally {
      this.finishing.delete(job.taskId);
    }
  }

  /**
   * What a coder without a transcript (Freebuff, Copilot) shows on its screen
   * now: the screen rendered as text, frames and blank lines dropped.
   */
  private async terminalExcerpt(agentId: number): Promise<string | undefined> {
    const session = this.ptyManager?.get(agentId);
    if (!session) return undefined;
    try {
      const rep = await session.replay();
      const term = new HeadlessTerminal({ cols: rep.cols, rows: rep.rows, scrollback: 300, allowProposedApi: true });
      await new Promise<void>((resolve) => term.write(rep.data, resolve));
      const buf = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = (buf.getLine(i)?.translateToString(true) ?? '')
          .replace(/[│┃║╭╮╰╯┌┐└┘├┤─━═▔▁]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (line.length > 1 && /[\p{L}\p{N}]/u.test(line)) lines.push(line);
      }
      term.dispose();
      const text = lines.slice(-30).join('\n');
      if (!text) return undefined;
      return 'Från terminalen:\n' + (text.length > SUMMARY_CHARS ? '…' + text.slice(-SUMMARY_CHARS) : text);
    } catch {
      return undefined;
    }
  }

  /** Put the project back as it was before the task. */
  async undo(taskId: string): Promise<{ ok: boolean; error?: string }> {
    const job = this.jobs[taskId];
    if (!job?.project || !job.snapshot) return { ok: false, error: 'det finns ingen ångra-punkt för den här uppgiften' };
    try {
      await git(job.project, ['reset', '--hard', '-q', job.snapshot]);
      await git(job.project, ['clean', '-fdq']);
      job.status = 'undone';
      this.save();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** The code change, for a reviewer. */
  async diff(taskId: string): Promise<string> {
    const job = this.jobs[taskId];
    if (!job?.project || !job.snapshot) return '';
    const to = job.after ?? 'HEAD';
    try {
      const d = await git(job.project, ['diff', job.snapshot, to]);
      return d.length > DIFF_CHARS ? d.slice(0, DIFF_CHARS) + '\n… (förkortad)' : d;
    } catch {
      return '';
    }
  }

  setReview(taskId: string, review: JobReview): void {
    const job = this.jobs[taskId];
    if (!job) return;
    job.review = review;
    this.save();
  }
}
