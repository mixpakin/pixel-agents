/**
 * A coders' discussion: the VD asks every terminal coder in a project one
 * question. Each writes its answer to its own file; when all have answered,
 * each reads the others' answers and writes again, for a number of rounds.
 *
 * Own files per coder and round (ai-diskussion/runda-1-claude.md) so two
 * coders never write the same file at once; the office keeps the whole
 * discussion in ai-diskussion/DISKUSSION.md and posts every answer in the
 * project chat.
 */

import * as fs from 'fs';
import * as path from 'path';

import type { Job, JobTracker } from './jobs.js';

export const DISCUSSION_DIR = 'ai-diskussion';
/** A coder that hasn't answered within this is skipped for the round. */
const ROUND_TIMEOUT_MS = 15 * 60_000;
const ANSWER_CHARS = 4000;

export interface DiscussionCoder {
  agentId: number;
  name: string;
}

interface Discussion {
  project: string;
  question: string;
  rounds: number;
  round: number;
  coders: DiscussionCoder[];
  /** taskId → coder, for this round. */
  pending: Map<string, DiscussionCoder>;
  roundStarted: number;
  answers: Array<{ round: number; name: string; text: string }>;
}

export interface DiscussionView {
  question: string;
  round: number;
  rounds: number;
  waitingFor: string[];
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'kodare'
  );
}

export class CoderDiscussions {
  private active = new Map<string, Discussion>();
  private timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly jobs: JobTracker,
    private readonly note: (project: string, from: string, text: string) => void,
  ) {
    this.timer = setInterval(() => this.checkTimeouts(), 30_000);
    this.timer.unref?.();
  }

  dispose(): void {
    clearInterval(this.timer);
  }

  view(project: string): DiscussionView | null {
    const d = this.active.get(project);
    if (!d) return null;
    return {
      question: d.question,
      round: d.round,
      rounds: d.rounds,
      waitingFor: [...d.pending.values()].map((c) => c.name),
    };
  }

  stop(project: string): boolean {
    if (!this.active.delete(project)) return false;
    this.note(project, 'System', 'Kodardiskussionen är avbruten.');
    return true;
  }

  stopAll(): void {
    for (const project of [...this.active.keys()]) this.stop(project);
  }

  async start(
    project: string,
    question: string,
    coders: DiscussionCoder[],
    rounds: number,
  ): Promise<{ ok: boolean; error?: string }> {
    if (this.active.has(project)) return { ok: false, error: 'en kodardiskussion pågår redan i projektet' };
    if (coders.length === 0) return { ok: false, error: 'inga kodare med terminal i projektet' };
    const d: Discussion = {
      project,
      question: question.trim().slice(0, 4000),
      rounds,
      round: 0,
      coders,
      pending: new Map(),
      roundStarted: 0,
      answers: [],
    };
    this.active.set(project, d);
    try {
      fs.mkdirSync(path.join(project, DISCUSSION_DIR), { recursive: true });
    } catch {
      /* the coders create it if need be */
    }
    this.note(
      project,
      'System',
      `Kodardiskussion: ${coders.map((c) => c.name).join(', ')} svarar, läser varandras svar och svarar igen (${rounds} ${rounds === 1 ? 'runda' : 'rundor'}).`,
    );
    await this.nextRound(d);
    return { ok: true };
  }

  private fileFor(d: Discussion, round: number, coder: DiscussionCoder): string {
    return path.join(d.project, DISCUSSION_DIR, `runda-${round}-${slug(coder.name)}.md`);
  }

  private async nextRound(d: Discussion): Promise<void> {
    if (this.active.get(d.project) !== d) return;
    d.round++;
    d.pending.clear();
    d.roundStarted = Date.now();
    const folder = path.join(d.project, DISCUSSION_DIR);
    for (const coder of d.coders) {
      const file = this.fileFor(d, d.round, coder);
      const text =
        d.round === 1
          ? `Diskussionsfråga från VD (svara bara – bygg och ändra inget annat): ${d.question} — ` +
            `Skriv ditt svar i filen ${file} (skapa den). Ändra inga andra filer.`
          : `Diskussion, runda ${d.round} av ${d.rounds}. Frågan: ${d.question} — ` +
            `Läs de andras svar från förra rundan i mappen ${folder} (filerna runda-${d.round - 1}-*.md). ` +
            `Skriv sedan ett nytt svar – håll med, bygg vidare eller invänd, och kom fram till ett gemensamt förslag – i filen ${file} (skapa den). Ändra inga andra filer.`;
      const taskId = `disc-${Date.now().toString(36)}-${coder.agentId}-${d.round}`;
      const sent = await this.jobs.send({
        taskId,
        agentId: coder.agentId,
        title: `Diskussion runda ${d.round}: ${d.question.slice(0, 120)}`,
        text,
        project: d.project,
        discussion: true,
      });
      if (sent.sent) d.pending.set(taskId, coder);
      else this.note(d.project, 'System', `${coder.name} kunde inte ta emot frågan (ingen terminal).`);
    }
    if (d.pending.size === 0) this.finish(d);
  }

  /** Called for every finished job; picks out this discussion's answers. */
  onJobFinished(job: Job): void {
    const d = job.project ? this.active.get(job.project) : undefined;
    const coder = d?.pending.get(job.taskId);
    if (!d || !coder) return;
    d.pending.delete(job.taskId);
    let answer = '';
    try {
      answer = fs.readFileSync(this.fileFor(d, d.round, coder), 'utf-8').trim();
    } catch {
      answer = job.summary ? `(skrev ingen fil – i terminalen:)\n${job.summary}` : '(inget svar)';
    }
    if (answer.length > ANSWER_CHARS) answer = answer.slice(0, ANSWER_CHARS) + '…';
    d.answers.push({ round: d.round, name: coder.name, text: answer });
    this.note(d.project, coder.name, `Runda ${d.round}:\n${answer}`);
    this.writeDocument(d);
    if (d.pending.size === 0) void this.advance(d);
  }

  private async advance(d: Discussion): Promise<void> {
    if (d.round < d.rounds) {
      this.note(d.project, 'System', `Alla har svarat i runda ${d.round}. Runda ${d.round + 1} börjar – alla läser varandras svar.`);
      await this.nextRound(d);
    } else {
      this.finish(d);
    }
  }

  private finish(d: Discussion): void {
    if (this.active.get(d.project) !== d) return;
    this.active.delete(d.project);
    this.writeDocument(d);
    this.note(
      d.project,
      'System',
      `Kodardiskussionen är klar. Hela diskussionen finns i ${path.join(d.project, DISCUSSION_DIR, 'DISKUSSION.md')}.`,
    );
  }

  private writeDocument(d: Discussion): void {
    const lines = [`# Diskussion`, '', `**Fråga:** ${d.question}`, ''];
    for (let r = 1; r <= d.round; r++) {
      const inRound = d.answers.filter((a) => a.round === r);
      if (!inRound.length) continue;
      lines.push(`## Runda ${r}`, '');
      for (const a of inRound) lines.push(`### ${a.name}`, '', a.text, '');
    }
    try {
      fs.writeFileSync(path.join(d.project, DISCUSSION_DIR, 'DISKUSSION.md'), lines.join('\n'));
    } catch {
      /* the chat still has every answer */
    }
  }

  private checkTimeouts(): void {
    for (const d of this.active.values()) {
      if (d.pending.size === 0 || Date.now() - d.roundStarted < ROUND_TIMEOUT_MS) continue;
      const late = [...d.pending.values()].map((c) => c.name);
      d.pending.clear();
      this.note(d.project, 'System', `${late.join(', ')} svarade inte på 15 minuter och hoppas över i runda ${d.round}.`);
      void this.advance(d);
    }
  }
}
