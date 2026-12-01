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
  /** queued: waits until its coder is free (one task at a time per terminal). */
  status: 'queued' | 'running' | 'done' | 'undone';
  /** The prompt typed into the terminal (kept while queued; cut from its screen in the report). */
  prompt?: string;
  /** No file changed: the coder delivered nothing (it may never have got the task). */
  empty?: boolean;
  /** Commit before the coder started. */
  snapshot?: string;
  /** Commit after it stopped. */
  after?: string;
  /** Why there is no snapshot (no git, not a project folder). */
  gitNote?: string;
  sawWorking?: boolean;
  /** The coder stopped at a question in its terminal (allow this path / run this command?): it waits for the VD. */
  waiting?: string;
  finishedAt?: number;
  /** The coder's last message (Claude), trimmed. */
  summary?: string;
  /** `git diff --stat` between the snapshots. */
  files?: string;
  review?: JobReview;
  /** Part of a coders' discussion (discussion.ts): no undo point, own report. */
  discussion?: boolean;
  /** A coder's turn in the project chat's team talk: text only, no undo point; its answer goes to the chat. */
  talk?: string;
}

const FILE = 'ai-office-jobs.json';
const MAX_JOBS = 150;
const TICK_MS = 2000;
/** A running job whose coder never started is given up after this. */
const NEVER_STARTED_MS = 120_000;
/**
 * A coder asking before it acts (Copilot's "Allow path access", Claude's "Do you want to …",
 * a folder-trust question): it is waiting for a person, not done.
 */
const APPROVAL_PROMPT =
  /allow (path|directory|file|url|tool) access|allow this (action|command|tool)|do you want to (proceed|run|allow|make|create|edit|trust)|do you trust the files|approve (this|the)|\(y\/n\)|\[y\/n\]|yes, and don'?t ask|this action may (read|write)/i;
/**
 * A CLI still at a start-up question (Claude's Bypass Permissions warning, a
 * folder-trust question). A task typed into it answers the menu: its Enter
 * picked "No, exit" and the coder quit. The task waits until a person answers.
 */
const STARTUP_GATE = /bypass permissions mode|yes, i accept|do you trust the files|trust this folder/i;
const SUMMARY_CHARS = 1500;
const DIFF_CHARS = 20000;
export const BRIEF_FILE = 'PROJEKT.md';

const GITIGNORE = ['node_modules/', '.godot/', '.import/', '*.log', ''].join('\n');

/** Run git in a folder; stdout, or throws with git's message. A coder's own
 *  git (Copilot runs `git status`) can hold the repo's lock for a moment:
 *  a lock error is tried again a few times before it counts. */
async function git(cwd: string, args: string[]): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await gitOnce(cwd, args);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt >= 5 || !/index\.lock|cannot lock ref|unable to create .*\.lock/i.test(msg)) throw err;
      await new Promise((r) => setTimeout(r, 1000 + attempt * 1000));
    }
  }
}

/** One repo, one office git operation at a time (snapshots and undo interleaved broke the lock). */
const repoQueues = new Map<string, Promise<unknown>>();
export function withRepo<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(dir).toLowerCase();
  const prev = repoQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  repoQueues.set(key, next.catch(() => undefined));
  return next;
}

function gitOnce(cwd: string, args: string[]): Promise<string> {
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
export function snapshot(dir: string, message: string): Promise<string> {
  return withRepo(dir, () => snapshotNow(dir, message));
}

/** The office's own scratch folder in a project (team answers): never part of the project's history. */
export const OFFICE_DIR = '.aioffice';
function keepOfficeFilesOut(dir: string): void {
  try {
    const exclude = path.join(dir, '.git', 'info', 'exclude');
    const now = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf-8') : '';
    if (!now.split(/\r?\n/).includes(`${OFFICE_DIR}/`)) {
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, `${now && !now.endsWith('\n') ? '\n' : ''}${OFFICE_DIR}/\n`);
    }
  } catch {
    /* best effort */
  }
}

async function snapshotNow(dir: string, message: string): Promise<string> {
  if (!fs.existsSync(path.join(dir, '.git'))) {
    await git(dir, ['init', '-q']);
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, GITIGNORE);
  }
  keepOfficeFilesOut(dir);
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
    /** A coder stopped at a question in its terminal and waits for the VD. */
    private readonly onWaiting?: (job: Job, question: string) => void,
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
    // A finished job's full prompt is needed only right after it ends (meeting answers check it).
    const old = Date.now() - 60 * 60_000;
    for (const j of all) if (j.prompt && j.status !== 'running' && j.status !== 'queued' && (j.finishedAt ?? j.sentAt) < old) delete j.prompt;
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
    talk?: string;
  }): Promise<{ sent: boolean; queued?: boolean; snapshot?: string; gitNote?: string }> {
    const session = this.ptyManager?.get(input.agentId);
    if (!session || session.hasExited) return { sent: false };
    const dir = knownProject(input.project);
    // The coder's terminal may sit in another folder: name the project's own.
    const where = dir ? `Projektmapp: ${dir} – skapa och ändra filer bara där. ` : '';
    const brief =
      dir && readBrief(dir).trim() ? `Läs ${path.join(dir, BRIEF_FILE)} först (mål och teknik). ` : '';
    // The task first: CLIs title the conversation after the start of the prompt.
    // PROJEKT.md is the project's shared memory: a coder that changed something records it there.
    const keep =
      brief && !input.discussion && !input.talk
        ? `Uppdatera sedan "## Status" (vad som är klart) och "## Nästa steg" i ${BRIEF_FILE} – skapa avsnitten om de saknas, ändra inget annat i filen. `
        : '';
    const prompt = `${input.text} — (${where}${brief}När du är klar: ${keep}skriv en kort sammanfattning av vad du gjorde.)`;
    const job: Job = {
      taskId: input.taskId,
      agentId: input.agentId,
      title: input.title.slice(0, 500),
      ...(dir ? { project: dir } : {}),
      sentAt: Date.now(),
      status: 'queued',
      prompt,
      ...(input.discussion ? { discussion: true } : {}),
      ...(input.talk ? { talk: input.talk } : {}),
      ...(!dir && !input.discussion && !input.talk ? { gitNote: 'Ingen ångra-punkt: uppgiften hör inte till ett projekt.' } : {}),
    };
    this.jobs[input.taskId] = job;
    // One task at a time per terminal: a second one typed into a busy TUI
    // landed in its input box behind the first and was never submitted.
    if (this.busyAgent(input.agentId, input.taskId)) {
      this.save();
      return { sent: true, queued: true };
    }
    await this.deliver(job);
    return { sent: true, ...(job.snapshot ? { snapshot: job.snapshot } : {}), ...(job.gitNote ? { gitNote: job.gitNote } : {}) };
  }

  /** Another job of this coder is running or waiting before this one. */
  private busyAgent(agentId: number, exceptTaskId: string): boolean {
    const mine = this.jobs[exceptTaskId];
    return Object.values(this.jobs).some(
      (j) =>
        j.agentId === agentId &&
        j.taskId !== exceptTaskId &&
        (j.status === 'running' || (j.status === 'queued' && (!mine || j.sentAt < mine.sentAt))),
    ) || !!this.store.get(agentId)?.turnActive;
  }

  /** Snapshot the project, then type the task into the coder's terminal and make sure it was submitted. */
  private async deliver(job: Job): Promise<void> {
    if (job.status !== 'queued') return;
    if (this.gated.has(job.taskId)) return;
    this.gated.add(job.taskId);
    let gate: string | undefined;
    try {
      gate = (await this.screenLines(job.agentId)).slice(-14).find((l) => STARTUP_GATE.test(l));
    } finally {
      this.gated.delete(job.taskId);
    }
    if (job.status !== 'queued') return;
    if (gate) {
      // Stays queued: tick() tries again every TICK_MS and delivers once it is answered.
      if (!job.waiting) {
        job.waiting = `Terminalen frågar något innan den startar ("${gate.trim().slice(0, 80)}") – svara i terminalen, sedan skickas uppgiften.`;
        this.save();
        this.onWaiting?.(job, job.waiting);
      }
      return;
    }
    job.waiting = undefined;
    job.status = 'running';
    job.sentAt = Date.now();
    this.save();
    if (job.project && !job.discussion && !job.talk) {
      try {
        job.snapshot = await snapshot(job.project, `Före: ${job.title}`);
      } catch (err) {
        job.gitNote = `Ingen ångra-punkt (git: ${err instanceof Error ? err.message : String(err)})`;
      }
    }
    const provider = this.store.get(job.agentId)?.providerId;
    const prompt = job.prompt ?? job.title;
    const sent = sendTaskToAgent(this.ptyManager, job.agentId, prompt, {
      paste: provider === 'freebuff' || provider === 'copilot',
    });
    this.save();
    if (!sent) {
      void this.finish(job, 'Kodarens terminal är stängd – uppgiften kom inte fram.');
      return;
    }
    void this.confirmSubmitted(job, prompt);
  }

  /**
   * A TUI busy drawing (an ad, a session starting) can swallow the Enter: the
   * task then sits in its input box. While the end of our prompt is still in
   * the screen's last lines (the input box), press Enter again — and only
   * then, so an Enter never answers a question the coder is asking.
   */
  private async confirmSubmitted(job: Job, prompt: string): Promise<void> {
    const tail = prompt.replace(/\s+/g, '').slice(-24);
    for (const wait of [2500, 4000, 6000]) {
      await new Promise((r) => setTimeout(r, wait));
      if (job.status !== 'running' || job.sawWorking) return;
      const bottom = (await this.screenLines(job.agentId)).slice(-8).join('').replace(/\s+/g, '');
      if (!bottom.includes(tail)) return;
      const session = this.ptyManager?.get(job.agentId);
      if (!session || session.hasExited) return;
      session.write('\r');
    }
  }

  private tick(): void {
    for (const job of Object.values(this.jobs)) {
      if (job.status === 'queued') {
        if (!this.finishing.has(job.taskId) && !this.busyAgent(job.agentId, job.taskId)) void this.deliver(job);
        continue;
      }
      if (job.status !== 'running' || this.finishing.has(job.taskId)) continue;
      const agent = this.store.get(job.agentId);
      if (!agent) {
        void this.finish(job, 'Kodaren lämnade kontoret innan den blev klar.');
        continue;
      }
      if (!job.sawWorking && !agent.turnActive && Date.now() - job.sentAt > NEVER_STARTED_MS) {
        void this.stopped(job, 'Kodaren började aldrig jobba – uppgiften kom troligen inte fram (står den kvar i terminalens skrivruta?).');
        continue;
      }
      if (agent.turnActive) {
        if (!job.sawWorking || job.waiting) {
          job.sawWorking = true;
          job.waiting = undefined;
          this.save();
        }
      } else if (job.sawWorking) {
        void this.stopped(job);
      }
    }
  }

  private checking = new Set<string>();
  /** Queued jobs whose terminal screen is being read before delivery. */
  private gated = new Set<string>();

  /** The coder went quiet: done — unless it is asking something in its terminal. */
  private async stopped(job: Job, note?: string): Promise<void> {
    if (this.checking.has(job.taskId)) return;
    this.checking.add(job.taskId);
    try {
      const lines = (await this.screenLines(job.agentId)).slice(-16);
      const at = lines.findIndex((l) => APPROVAL_PROMPT.test(l));
      if (at >= 0) {
        if (!job.waiting) {
          job.waiting = lines.slice(at, at + 3).join(' ').replace(/\s+/g, ' ').trim().slice(0, 200);
          this.save();
          try {
            this.onWaiting?.(job, job.waiting);
          } catch (err) {
            console.error('[Pixel Agents] AI Office waiting report failed:', err);
          }
        }
        return;
      }
      if (job.status === 'running' && !this.finishing.has(job.taskId)) await this.finish(job, note);
    } finally {
      this.checking.delete(job.taskId);
    }
  }

  /** The coder stopped: snapshot the result and write the report. */
  async finish(job: Job, note?: string): Promise<void> {
    this.finishing.add(job.taskId);
    try {
      const agent = this.store.get(job.agentId);
      const said =
        lastAssistantText(agent?.jsonlFile || undefined, job.sentAt) ??
        (await this.terminalExcerpt(job.agentId, job.prompt));
      if (said) job.summary = said;
      else if (note) job.summary = note;
      if (job.project && job.snapshot) {
        try {
          job.after = await snapshot(job.project, `Efter: ${job.title}`);
          const stat = (
            await withRepo(job.project, () => git(job.project!, ['diff', '--stat', job.snapshot!, job.after!]))
          ).trim();
          job.files = stat || 'Inga filer ändrades.';
          job.empty = !stat;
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
  /** The terminal's screen (and scrollback) as text lines, frames dropped. */
  /** The coder's screen now: its last `n` lines with text (the live view). */
  async screen(agentId: number, n = 18): Promise<string[]> {
    return (await this.screenLines(agentId)).slice(-n);
  }

  /** The project's jobs now running or waiting, oldest first. */
  activeIn(project: string): Job[] {
    return Object.values(this.jobs)
      .filter((j) => j.project === project && (j.status === 'running' || j.status === 'queued'))
      .sort((a, b) => a.sentAt - b.sentAt);
  }

  private async screenLines(agentId: number): Promise<string[]> {
    const session = this.ptyManager?.get(agentId);
    if (!session) return [];
    try {
      const rep = await session.replay();
      const term = new HeadlessTerminal({ cols: rep.cols, rows: rep.rows, scrollback: 300, allowProposedApi: true });
      await new Promise<void>((resolve) => term.write(rep.data, resolve));
      const buf = term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = (buf.getLine(i)?.translateToString(true) ?? '')
          .replace(/[│┃║╭╮╰╯┌┐└┘├┤─━═▔▁█▍]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (line.length > 1 && /[\p{L}\p{N}]/u.test(line)) lines.push(line);
      }
      term.dispose();
      return lines;
    } catch {
      return [];
    }
  }

  /**
   * What a coder without a transcript (Freebuff, Copilot) shows on its screen
   * now — without the ads, banners and the prompt we typed ourselves.
   */
  private async terminalExcerpt(agentId: number, prompt?: string): Promise<string | undefined> {
    const lines = (await this.screenLines(agentId)).filter(
      (l) =>
        !/Ad \[Report|Refer friends|day streak|May use data|Copy invite|Learn More|Star on GitHub|for history|model to change|Enter a coding task|End session|^Chat:/i.test(
          l,
        ),
    );
    let text = lines.join('\n');
    // The prompt wraps across lines on screen: drop it by its words.
    if (prompt) {
      const words = prompt.replace(/\s+/g, ' ').trim();
      const flat = text.replace(/\s+/g, ' ');
      if (flat.includes(words)) text = flat.split(words).join(' ').trim();
    }
    text = text.split('\n').slice(-30).join('\n').trim();
    if (!text) return undefined;
    return 'Från terminalen:\n' + (text.length > SUMMARY_CHARS ? '…' + text.slice(-SUMMARY_CHARS) : text);
  }

  /** Put the project back as it was before the task. */
  async undo(taskId: string): Promise<{ ok: boolean; error?: string }> {
    const job = this.jobs[taskId];
    if (!job?.project || !job.snapshot) return { ok: false, error: 'det finns ingen ångra-punkt för den här uppgiften' };
    try {
      const dir = job.project;
      const snap = job.snapshot;
      await withRepo(dir, async () => {
        await git(dir, ['reset', '--hard', '-q', snap]);
        await git(dir, ['clean', '-fdq']);
      });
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
