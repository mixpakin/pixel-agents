/**
 * Project autopilot: one goal ("Skapa ett spel där …") carried through by the
 * office. A chat AI plans it as parts; the VD approves the plan; the parts go
 * to the coders (one part per coder at a time, never two parts on the same
 * files at once); every finished part is reviewed by a chat AI and goes back
 * to its coder until approved, at most `maxFixes` times. Everything is told in
 * the project chat and can be stopped at any time.
 *
 * The office decides nothing on its own the VD hasn't approved: the plan waits
 * for "Godkänn plan", and a part that fails its reviews is left for the VD.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SERVER_JSON_DIR } from '../constants.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';
import type { Job, JobTracker } from './jobs.js';
import { readBrief, writeBrief } from './jobs.js';
import { projectBirth } from './chat.js';

export interface Crew {
  agentId: number;
  name: string;
  /** What it is good at, and how much quota it has left (for the plan). */
  about?: string;
}

export interface PlanPart {
  id: number;
  title: string;
  detail: string;
  files: string[];
  coder: string;
  status: 'todo' | 'building' | 'review' | 'done' | 'failed';
  fixes: number;
  taskId?: string;
  verdict?: string;
  /** When its coder got it (the log shows how long it has been building). */
  startedAt?: number;
  /** Added mid-build from an idea or an improvement round. */
  added?: boolean;
}

/** One line of the autopilot's log: what happened, when. */
export interface AutopilotLogLine {
  at: number;
  from: string;
  text: string;
}

export interface AutopilotState {
  project: string;
  goal: string;
  status: 'planning' | 'approve' | 'building' | 'paused' | 'done' | 'stopped';
  brief?: string;
  parts: PlanPart[];
  planner?: string;
  startedAt: number;
  /** Everything the autopilot said, newest last (the log in HQ). */
  log?: AutopilotLogLine[];
  /** An idea being turned into parts right now. */
  adding?: string;
}

export interface AutopilotDeps {
  jobs: JobTracker;
  note: (project: string, from: string, text: string) => void;
  /** One question to a chat AI. */
  ask: (staffId: string, system: string, user: string, opts?: { timeoutMs?: number }) => Promise<{ text?: string; error?: string }>;
  /** The project's chat AIs (planner first) and coders, as chosen for its chat. */
  team: (project: string) => { chatAis: Array<{ id: string; name: string }>; coders: Crew[] };
  /** A chat AI reviews a finished job: its text ends "Bedömning: …". */
  review: (job: Job, staffId: string) => Promise<{ text?: string; error?: string }>;
  /** The coder (or a new one of the same AI) working in the project's own folder. */
  place: (project: string, coder: Crew) => Promise<Crew>;
  /** The project chat's recent lines, so a plan knows what was decided there. */
  history: (project: string) => string;
  /** False when the coder's quota is out: its part goes to the next best coder. */
  canWork: (coder: Crew) => boolean;
}

const FILE = 'ai-office-autopilot.json';
const MAX_PARTS = 6;
/** Planning is a long answer: more time than a chat line. */
const PLAN_TIMEOUT_MS = 180_000;
export const AUTOPILOT_MAX_FIXES = 2;

/** The project's own code, short, so a planner adding to it knows what is there. */
function readCode(project: string): string {
  const out: string[] = [];
  let left = 7_000;
  const walk = (dir: string, depth: number) => {
    if (depth > 2 || left <= 0) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (left <= 0) return;
      if (e.name.startsWith('.') || /^(node_modules|ai-diskussion|dist|build)$/.test(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (/\.(html|js|css|json|ts)$/i.test(e.name)) {
        try {
          const text = fs.readFileSync(full, 'utf-8').slice(0, Math.min(4000, left));
          left -= text.length;
          out.push(`--- ${path.relative(project, full)} ---\n${text}`);
        } catch {
          /* unreadable: skip */
        }
      }
    }
  };
  walk(project, 0);
  return out.length ? `Koden som finns (förkortad):\n${out.join('\n')}` : '';
}

function stateFile(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
}

/** The plan out of a model's answer (JSON, possibly wrapped in prose). */
export function parsePlan(text: string): {
  brief: string;
  parts: Array<{ title: string; detail: string; files: string[]; coder?: string }>;
} {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { brief: '', parts: [] };
  try {
    const data = JSON.parse(text.slice(start, end + 1)) as { brief?: unknown; parts?: unknown };
    const parts = Array.isArray(data.parts)
      ? data.parts
          .map((p) => {
            const r = (p ?? {}) as { title?: unknown; detail?: unknown; files?: unknown; coder?: unknown };
            return {
              title: typeof r.title === 'string' ? r.title.trim().slice(0, 200) : '',
              detail: typeof r.detail === 'string' ? r.detail.trim().slice(0, 1500) : '',
              files: Array.isArray(r.files)
                ? r.files.filter((f): f is string => typeof f === 'string').map((f) => f.trim()).filter(Boolean).slice(0, 10)
                : [],
              ...(typeof r.coder === 'string' ? { coder: r.coder.trim().slice(0, 60) } : {}),
            };
          })
          .filter((p) => p.title)
          .slice(0, MAX_PARTS)
      : [];
    return { brief: typeof data.brief === 'string' ? data.brief.trim().slice(0, 4000) : '', parts };
  } catch {
    return { brief: '', parts: [] };
  }
}

export class Autopilot {
  private states: Record<string, AutopilotState> = {};
  private reviewerTurn = 0;
  /** Says it in the project chat and keeps it in the autopilot's log. */
  private readonly note: AutopilotDeps['note'];

  constructor(private readonly deps: AutopilotDeps) {
    this.note = (project, from, text) => {
      const st = this.states[project];
      if (st) {
        st.log = [...(st.log ?? []), { at: Date.now(), from, text: text.slice(0, 600) }].slice(-200);
      }
      deps.note(project, from, text);
    };
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf-8')) as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) this.states = raw as Record<string, AutopilotState>;
    } catch {
      /* none yet */
    }
    // After a restart: pick up parts left half-way once the office is up again.
    const later = setTimeout(() => {
      for (const st of Object.values(this.states)) {
        if (st.status === 'building' || st.status === 'paused') void this.recover(st).then(() => this.dispatch(st));
      }
    }, 20_000);
    later.unref?.();
  }

  private save(): void {
    try {
      writeJsonAtomic(stateFile(), this.states);
    } catch (err) {
      console.error('[Pixel Agents] Autopilot save failed:', err);
    }
  }

  view(project: string): AutopilotState | null {
    const s = this.states[project];
    // An autopilot of an old project under the same name is not this one's.
    return s && s.startedAt >= projectBirth(project) ? s : null;
  }

  private active(project: string): AutopilotState | undefined {
    const s = this.view(project) ?? undefined;
    return s && (s.status === 'planning' || s.status === 'approve' || s.status === 'building' || s.status === 'paused') ? s : undefined;
  }

  /** Plan the goal; the plan then waits for the VD. */
  async start(project: string, goal: string): Promise<{ ok: boolean; error?: string }> {
    if (this.active(project)) return { ok: false, error: 'autopiloten kör redan i projektet – stoppa den först' };
    const { chatAis, coders } = this.deps.team(project);
    if (chatAis.length === 0) return { ok: false, error: 'autopiloten behöver en chatt-AI i projektchatten som planerar' };
    if (coders.length === 0) return { ok: false, error: 'autopiloten behöver minst en kodare i projektchatten' };
    const planner = chatAis[0];
    const state: AutopilotState = {
      project,
      goal: goal.trim().slice(0, 3000),
      status: 'planning',
      parts: [],
      planner: planner.name,
      startedAt: Date.now(),
    };
    this.states[project] = state;
    this.save();
    this.note(project, 'System', `Autopilot: ${planner.name} gör en plan för "${state.goal}"…`);
    let listing = '';
    try {
      listing = fs
        .readdirSync(project)
        .filter((f) => !f.startsWith('.'))
        .slice(0, 60)
        .join(', ');
    } catch {
      /* an empty or missing folder */
    }
    const brief = readBrief(project);
    const asked = await this.askPlanner(
      project,
      chatAis,
      'Du är projektledare för AI-kodare som bygger åt VD. Dela upp målet i 2–6 delar som byggs i ordning; ' +
        'varje del ska gå att bygga och testa för sig och säga vilka filer den skapar eller ändrar (relativa sökvägar i projektmappen). ' +
        'Första delen lägger grunden (t.ex. index.html + spelloop) så att resten kan bygga vidare. Håll det enkelt och körbart i webbläsaren om inget annat sägs. ' +
        'VD:ns MÅL GÄLLER FÖRST: säger målet en teknik (t.ex. HTML5/Canvas, Godot, Python) så använder du den, även om briefen eller chatten säger något annat. ' +
        'Ge varje del till den kodare som passar bäst (styrkor och kvot står nedan; ge inget till en kodare vars kvot är slut, och lägg mest på de som har mycket kvar). ' +
        'Svara ENDAST med JSON: {"brief":"teknik, stil och regler i några rader","parts":[{"title":"kort","detail":"vad som ska göras, konkret","files":["index.html"],"coder":"exakt namn ur listan"}]}',
      [
        `Mål: ${state.goal}`,
        (() => {
          const h = this.deps.history(project);
          return h ? `Det som sagts i projektchatten (beslut gäller):\n${h}` : '';
        })(),
        brief ? `Nuvarande projektbrief:\n${brief.slice(0, 3000)}` : 'Ingen projektbrief än.',
        listing ? `Filer i projektmappen nu: ${listing}` : 'Projektmappen är tom.',
        `Kodare som kan bygga:\n${coders.map((c) => `- ${c.name}: ${c.about ?? 'kodare'}`).join('\n')}`,
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
    if (this.states[project] !== state || state.status !== 'planning') return { ok: true };
    const plan = asked.plan;
    if (plan.parts.length === 0) {
      state.status = 'stopped';
      this.save();
      this.note(project, 'System', `Autopiloten fick ingen plan: ${asked.error ?? 'svaret gick inte att läsa'}. Försök igen.`);
      return { ok: false, error: 'ingen plan' };
    }
    state.brief = plan.brief;
    state.parts = plan.parts.map((p, i) => ({
      id: i + 1,
      ...p,
      coder: (coders.find((c) => c.name.toLowerCase() === (p.coder ?? '').toLowerCase()) ?? coders[i % coders.length]).name,
      status: 'todo',
      fixes: 0,
    }));
    state.status = 'approve';
    this.save();
    this.note(
      project,
      asked.by?.name ?? planner.name,
      [
        `Plan för "${state.goal}":`,
        ...state.parts.map((p) => `${p.id}. ${p.title} → ${p.coder}${p.files.length ? ` (${p.files.join(', ')})` : ''}\n   ${p.detail}`),
        plan.brief ? `\nTeknik och stil: ${plan.brief}` : '',
        '\nGodkänn planen för att börja bygga.',
      ]
        .filter(Boolean)
        .join('\n'),
    );
    return { ok: true };
  }

  /** The VD approved the plan: build. */
  async approve(project: string): Promise<{ ok: boolean; error?: string }> {
    const state = this.states[project];
    if (!state || state.status !== 'approve') return { ok: false, error: 'ingen plan väntar på godkännande' };
    state.status = 'building';
    try {
      const old = readBrief(project);
      if (state.brief && !old.trim()) {
        writeBrief(project, `# ${path.basename(project)}\n\n## Mål\n${state.goal}\n\n## Teknik och stil\n${state.brief}\n`);
      } else if (state.brief) {
        // The approved plan wins over an older brief (it may name another technology):
        // its section, kept last, says so; the VD's own text above stays.
        const head = '## Gäller nu (senast godkända plan – går före det som står ovanför)';
        const kept = old.split(head)[0].trimEnd();
        writeBrief(project, `${kept}\n\n${head}\nMål: ${state.goal}\n\n${state.brief}\n`);
      }
    } catch {
      /* the coders get the plan in their tasks anyway */
    }
    this.save();
    this.note(project, 'System', 'Planen är godkänd – autopiloten delar ut delarna till kodarna.');
    await this.dispatch(state);
    return { ok: true };
  }

  stop(project: string): boolean {
    const state = this.active(project);
    if (!state) return false;
    state.status = 'stopped';
    this.save();
    this.note(project, 'System', 'Autopiloten är stoppad. Kodare som redan jobbar gör klart sin del, men inget nytt delas ut.');
    return true;
  }

  /** No new parts start; the ones being built finish and are reviewed. */
  pause(project: string): boolean {
    const state = this.view(project);
    if (!state || state.status !== 'building') return false;
    state.status = 'paused';
    this.save();
    this.note(project, 'System', '⏸️ Autopiloten är pausad. Delar som byggs nu görs klart och granskas, men inget nytt delas ut förrän du trycker Fortsätt.');
    return true;
  }

  /** Go on building (after a pause or a stop). */
  async resume(project: string): Promise<boolean> {
    const state = this.view(project);
    if (!state || (state.status !== 'paused' && state.status !== 'stopped')) return false;
    if (!state.parts.length) return false;
    state.status = 'building';
    this.save();
    this.note(project, 'System', '▶️ Autopiloten fortsätter.');
    await this.dispatch(state);
    return true;
  }

  /**
   * An idea from the VD (or the team) joins the plan being built: the planner turns
   * it into new parts after the ones there, keeping off files that are being built.
   * With no autopilot in the project it starts one with the idea as its goal.
   */
  async addIdea(project: string, idea: string, origin = 'VD'): Promise<{ ok: boolean; error?: string }> {
    const state = this.view(project);
    if (!state) return this.start(project, idea);
    if (state.status === 'planning') return { ok: false, error: 'planen görs just nu – vänta tills den är klar' };
    if (state.adding) return { ok: false, error: 'en idé läggs redan in – vänta lite' };
    const { chatAis, coders } = this.deps.team(project);
    if (!chatAis.length || !coders.length) return { ok: false, error: 'autopiloten behöver en chatt-AI och en kodare i projektet' };
    const planner = chatAis[0];
    const clean = idea.trim().slice(0, 3000);
    state.adding = clean;
    this.save();
    this.note(project, 'System', `💡 ${origin === 'VD' ? 'Din idé' : 'Teamets förslag'} läggs in i autopiloten – ${planner.name} gör delar av den…`);
    try {
      const asked = await this.askPlanner(
        project,
        chatAis,
        'Du är projektledare. Ett bygge pågår redan; lägg till NYA delar för idén nedan, efter de som finns (1–4 delar). ' +
          'Bygg vidare på koden som finns – skriv inte om allt. Krocka inte: rör helst inte filer som en pågående del (🔨/🔍) jobbar med; ' +
          'måste du, säg det i detail så väntar den delen. Ge varje del till den kodare som passar bäst. ' +
          'Svara ENDAST med JSON: {"parts":[{"title":"kort","detail":"vad som ska göras, konkret","files":["index.html"],"coder":"exakt namn ur listan"}]}',
        [
          `Idé${origin === 'VD' ? ' från VD' : ' från teamets förbättringsrunda'}: ${clean}`,
          `Hela målet hittills: ${state.goal}`,
          state.brief ? `Teknik och stil: ${state.brief}` : '',
          `Planen nu:\n${state.parts.map((p) => `${p.id}. ${p.title} [${p.status}] (${p.files.join(', ')})`).join('\n')}`,
          (() => {
            const h = this.deps.history(project);
            return h ? `Det som sagts i projektchatten:\n${h}` : '';
          })(),
          readCode(project),
          `Kodare:\n${coders.map((c) => `- ${c.name}: ${c.about ?? 'kodare'}`).join('\n')}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      );
      const plan = asked.plan;
      if (!plan.parts.length) {
        this.note(project, 'System', `Idén kunde inte göras om till delar: ${asked.error ?? 'svaret gick inte att läsa'}. Försök igen.`);
        return { ok: false, error: 'inga delar' };
      }
      const first = state.parts.reduce((m, p) => Math.max(m, p.id), 0) + 1;
      const added = plan.parts.slice(0, 4).map((p, i) => ({
        id: first + i,
        ...p,
        coder: (coders.find((c) => c.name.toLowerCase() === (p.coder ?? '').toLowerCase()) ?? coders[i % coders.length]).name,
        status: 'todo' as const,
        fixes: 0,
        added: true,
      }));
      state.parts.push(...added);
      state.goal = `${state.goal}\nTillägg: ${clean}`.slice(-3000);
      const wasIdle = state.status === 'done' || state.status === 'stopped';
      if (wasIdle) state.status = 'building';
      this.save();
      this.note(
        project,
        asked.by?.name ?? planner.name,
        [
          `Nya delar i planen${origin === 'VD' ? '' : ' (från förbättringsrundan)'}:`,
          ...added.map((p) => `${p.id}. ${p.title} → ${p.coder}${p.files.length ? ` (${p.files.join(', ')})` : ''}\n   ${p.detail}`),
          state.status === 'paused'
            ? '\nAutopiloten är pausad – tryck Fortsätt så byggs de.'
            : state.status === 'approve'
              ? '\nDe följer med när du godkänner planen.'
              : '\nDe byggs när det som pågår är klart.',
        ].join('\n'),
      );
      if (state.status === 'building') await this.dispatch(state);
      return { ok: true };
    } finally {
      state.adding = undefined;
      this.save();
    }
  }

  stopAll(): void {
    for (const project of Object.keys(this.states)) this.stop(project);
  }

  /** Hand out the parts that can start: their coder is free and no running part shares a file. */
  private async dispatch(state: AutopilotState): Promise<void> {
    if (state.status !== 'building') return;
    await this.recover(state);
    const { coders } = this.deps.team(state.project);
    const busyCoders = new Set(state.parts.filter((p) => p.status === 'building' || p.status === 'review').map((p) => p.coder));
    const busyFiles = new Set(
      state.parts.filter((p) => p.status === 'building' || p.status === 'review').flatMap((p) => p.files.map((f) => f.toLowerCase())),
    );
    for (const part of state.parts) {
      if (part.status !== 'todo') continue;
      // The first part lays the base: nothing else starts before it is through.
      const base = state.parts[0];
      if (part !== base && (base.status === 'todo' || base.status === 'building' || base.status === 'review')) continue;
      // Never two parts on the same file at once; a part naming no files waits for a quiet moment.
      if (part.files.length === 0 ? busyFiles.size > 0 || busyCoders.size > 0 : part.files.some((f) => busyFiles.has(f.toLowerCase()))) {
        continue;
      }
      // "Freebuff" in the plan is also its project copy "Freebuff-<projekt>".
      const stem = (n: string) => n.split(/-| · /)[0].trim().toLowerCase();
      let coder = coders.find((c) => c.name === part.coder) ?? coders.find((c) => stem(c.name) === stem(part.coder));
      if (coder && !this.deps.canWork(coder)) {
        // Its quota is out: the next best coder with quota left takes the part.
        const next = coders.find((c) => c !== coder && !busyCoders.has(c.name) && this.deps.canWork(c));
        if (next) {
          this.note(state.project, 'System', `${coder.name}s kvot är slut – ${next.name} tar del ${part.id}.`);
          coder = next;
          part.coder = next.name;
        }
      }
      if (!coder || busyCoders.has(coder.name)) {
        // Its coder left or is busy: any free coder of the project takes it.
        coder = coders.find((c) => !busyCoders.has(c.name));
        if (!coder) continue;
        part.coder = coder.name;
      }
      // Taken before the await: a second dispatch running meanwhile must not send it too.
      part.status = 'building';
      busyCoders.add(coder.name);
      await this.sendPart(state, part, coder);
      for (const f of part.files) busyFiles.add(f.toLowerCase());
    }
    this.save();
    this.checkDone(state);
  }

  private async sendPart(state: AutopilotState, part: PlanPart, asked: Crew, fixFrom?: string): Promise<void> {
    const coder = await this.deps.place(state.project, asked);
    const n = state.parts.length;
    const text = fixFrom
      ? `Autopilot – rätta del ${part.id}/${n} "${part.title}". Granskaren säger: ${fixFrom.slice(0, 1500)} — Rätta det som behövs, bara i den här delen.`
      : `Autopilot – del ${part.id}/${n}: ${part.title}. ${part.detail}` +
        (part.files.length ? ` Filer: ${part.files.join(', ')}.` : '') +
        ` Hela målet: ${state.goal}. Bygg bara den här delen och se till att det som redan finns fortsätter fungera.`;
    const taskId = `auto-${Date.now().toString(36)}-${part.id}-${part.fixes}`;
    const sent = await this.deps.jobs.send({
      taskId,
      agentId: coder.agentId,
      title: `Del ${part.id}: ${part.title}${fixFrom ? ' (rättning)' : ''}`,
      text,
      project: state.project,
    });
    if (!sent.sent) {
      part.status = 'failed';
      this.note(state.project, 'System', `Del ${part.id} kunde inte skickas till ${coder.name} (ingen terminal).`);
      return;
    }
    part.status = 'building';
    part.taskId = taskId;
    part.startedAt = Date.now();
    this.note(state.project, 'System', `Del ${part.id} "${part.title}" ${fixFrom ? 'tillbaka till' : '→'} ${coder.name}.`);
  }

  /** Every finished job: the autopilot's own ones go to review. */
  /**
   * A plan from the first chat AI that gives one: planning is a long answer, so it
   * gets more time, and a slow or busy planner hands over to the next.
   */
  private async askPlanner(
    project: string,
    chatAis: Array<{ id: string; name: string }>,
    system: string,
    user: string,
  ): Promise<{ plan: ReturnType<typeof parsePlan>; by?: { id: string; name: string }; error?: string }> {
    let error: string | undefined;
    for (const who of chatAis) {
      const answer = await this.deps.ask(who.id, system, user, { timeoutMs: PLAN_TIMEOUT_MS });
      const plan = answer.text ? parsePlan(answer.text) : { brief: '', parts: [] };
      if (plan.parts.length) return { plan, by: who };
      error = answer.error ?? 'svaret gick inte att läsa';
      const next = chatAis[chatAis.indexOf(who) + 1];
      if (next) this.note(project, 'System', `${who.name} kunde inte planera (${error}) – ${next.name} tar över.`);
    }
    return { plan: { brief: '', parts: [] }, error };
  }

  /** Finished jobs being reviewed right now (in this process). */
  private handling = new Set<string>();

  async onJobFinished(job: Job): Promise<boolean> {
    if (this.handling.has(job.taskId)) return true;
    this.handling.add(job.taskId);
    try {
      return await this.handleFinished(job);
    } finally {
      this.handling.delete(job.taskId);
    }
  }

  /**
   * After a restart a part can be left mid-way: "building" with its job already done
   * (the report came while nobody listened), or "granskas" with no review running.
   * Pick them up again; a part whose job is gone starts over.
   */
  private async recover(state: AutopilotState): Promise<void> {
    for (const part of state.parts) {
      if (part.status !== 'building' && part.status !== 'review') continue;
      const job = part.taskId ? this.deps.jobs.get(part.taskId) : undefined;
      if (!job || job.status === 'undone') {
        part.status = 'todo';
        this.save();
        continue;
      }
      if (job.status === 'done' && !this.handling.has(job.taskId)) {
        this.note(state.project, 'System', `Del ${part.id} blev avbruten (omstart) – den ${part.status === 'review' ? 'granskas' : 'tas om hand'} nu.`);
        void this.onJobFinished(job);
      }
    }
  }

  private async handleFinished(job: Job): Promise<boolean> {
    const state = job.project ? this.states[job.project] : undefined;
    const part = state?.parts.find((p) => p.taskId === job.taskId);
    if (!state || !part) return false;
    // Paused: what was being built is still reviewed (nothing is lost), nothing new starts.
    if (state.status !== 'building' && state.status !== 'paused') {
      part.status = 'todo';
      this.save();
      return true;
    }
    const { chatAis, coders } = this.deps.team(state.project);
    // Nothing changed in the folder: the coder delivered nothing (the task may
    // never have reached it). No review to spend — try another coder.
    if (job.empty) {
      if (part.fixes < AUTOPILOT_MAX_FIXES) {
        part.fixes++;
        const other =
          coders.find((c) => c.name !== part.coder && /claude/i.test(c.name) && this.deps.canWork(c)) ??
          coders.find((c) => c.name !== part.coder && this.deps.canWork(c)) ??
          coders[0];
        this.note(
          state.project,
          'System',
          `Del ${part.id}: ${part.coder} ändrade inga filer. ${other && other.name !== part.coder ? `${other.name} tar över.` : 'Den får ett nytt försök.'}`,
        );
        if (other) {
          part.coder = other.name;
          part.status = 'todo';
          this.save();
          await this.dispatch(state);
          return true;
        }
      }
      part.status = 'failed';
      part.verdict = 'Inga filer levererades';
      this.note(state.project, 'System', `Del ${part.id} levererade inga filer efter ${part.fixes + 1} försök – titta på den själv.`);
      this.save();
      await this.dispatch(state);
      return true;
    }
    part.status = 'review';
    this.save();
    // A reviewer that is busy (two parts done at once) or fails hands over to
    // the next chat AI; a part is never passed unreviewed.
    let reviewText = '';
    let reviewer: { id: string; name: string } | undefined;
    for (let round = 0; round < 3 && !reviewText; round++) {
      if (round > 0) await new Promise((r) => setTimeout(r, 20_000));
      for (let k = 0; k < chatAis.length && !reviewText; k++) {
        const who = chatAis[(this.reviewerTurn + k) % chatAis.length];
        const r = await this.deps.review(job, who.id);
        if (r.text) {
          reviewText = r.text;
          reviewer = who;
        }
      }
    }
    this.reviewerTurn++;
    if (!reviewer) {
      part.status = 'failed';
      part.verdict = 'Kunde inte granskas';
      this.note(state.project, 'System', `Ingen chatt-AI kunde granska del ${part.id} just nu – den räknas inte som klar. Granska den på Tavlan.`);
    } else {
      this.note(state.project, reviewer.name, `Granskning av del ${part.id} "${part.title}":\n${reviewText}`);
      const approved = !/Bedömning:\s*\**\s*Fixa/i.test(reviewText);
      if (approved) {
        part.status = 'done';
        part.verdict = 'Godkänd';
      } else if (part.fixes < AUTOPILOT_MAX_FIXES && state.status === 'building') {
        part.fixes++;
        const coder =
          coders.find((c) => c.name === part.coder) ??
          coders.find((c) => c.name.split(/-| · /)[0].trim() === part.coder.split(/-| · /)[0].trim()) ??
          coders[0];
        if (coder) await this.sendPart(state, part, coder, reviewText);
        else part.status = 'failed';
      } else {
        part.status = 'failed';
        part.verdict = 'Underkänd efter rättningar – titta på den själv';
        this.note(state.project, 'System', `Del ${part.id} blev inte godkänd efter ${AUTOPILOT_MAX_FIXES} rättningar. Autopiloten går vidare; titta på den själv (Ångra finns på Tavlan).`);
      }
    }
    this.save();
    await this.dispatch(state);
    return true;
  }

  private checkDone(state: AutopilotState): void {
    if (state.status !== 'building' && state.status !== 'paused') return;
    if (state.parts.some((p) => p.status === 'todo' || p.status === 'building' || p.status === 'review')) return;
    state.status = 'done';
    this.save();
    const failed = state.parts.filter((p) => p.status === 'failed');
    this.note(
      state.project,
      'System',
      `Autopiloten är klar: ${state.parts.length - failed.length} av ${state.parts.length} delar godkända` +
        (failed.length ? ` (inte godkända: ${failed.map((p) => p.id).join(', ')})` : '') +
        '. Tryck Förhandsvisa på Tavlan för att prova.',
    );
  }
}
