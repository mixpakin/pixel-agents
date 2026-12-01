/**
 * AI Office HQ API (standalone only), behind the same token check as the
 * whiteboard. The HQ page (webview-ui/public/whiteboard.html) polls GET
 * /api/aioffice and posts the VD's actions.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { AgentRuntime } from '../agentRuntime.js';
import type { AgentStateStore } from '../agentStateStore.js';
import type { TerminalSessions } from '../terminal/terminalSessions.js';
import { listDirectories } from '../directories.js';
import { whiteboardAgents } from '../whiteboard.js';
import { AiOfficeChat } from './chat.js';
import { Autopilot } from './autopilot.js';
import { Chef, CHEF_INTERVALS } from './chef.js';
import { ensureRoom, type RoomChange } from './projectRooms.js';
import { CoderDiscussions } from './discussion.js';
import { projectMembers, saveProjectMembers } from './projectMembers.js';
import { projectSettings, saveProjectSettings } from './projectSettings.js';
import type { Job } from './jobs.js';
import { BRIEF_FILE, JobTracker, knownProject, OFFICE_DIR, readBrief, writeBrief } from './jobs.js';
import { chatCompletion, cleanApiKey, LLM_SERVICES, serviceById } from './llm.js';
import { loadOrg, parseLevels, saveOrgLevels, subordinatesOf } from './org.js';
import { codersIn, codersInFolder, coderOf, forgetCoder, hireCoder, parkCoder, type CoderAi } from './coders.js';

/** A project copy of a coder (Freebuff-<projekt>) idle this long is closed. */
const TEMP_CODER_IDLE_MS = 10 * 60_000;
import type { FurnitureAsset } from '../../../core/src/assets/manifestUtils.js';
import type { HookProvider } from '../../../core/src/provider.js';
import { registerBuildRoutes } from './buildRoutes.js';
import { type ApiStaffMember, cleanName, cleanRole, limitOf, loadStaff, StaffRoster, targetFor, usageOf } from './staff.js';
import { usageLimitsMessage } from '../usageLimits.js';

type Guard = (request: FastifyRequest, reply: FastifyReply) => boolean;

/** Entries of the chat log sent to the page. */
const LOG_SENT = 150;
/** Jobs sent to HQ each poll (its task cards show the newest). */
const HQ_JOBS_SENT = 40;

function body(request: FastifyRequest): Record<string, unknown> {
  const b = request.body;
  return typeof b === 'object' && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

export function registerAiOfficeRoutes(
  app: FastifyInstance,
  deps: {
    store: AgentStateStore;
    runtime: AgentRuntime;
    ptyManager: TerminalSessions | undefined;
    privileged: Guard;
    /** Whether a preview URL's token (and the request's Host) grants access. */
    previewAllowed?: (token: string, host: string | undefined) => boolean;
    /** To start a coder in a project's folder (Claude needs its provider). */
    claudeProvider?: HookProvider;
    bypassPermissions?: () => boolean;
    /** The furniture catalog, for Freebuff's build chat. */
    furniture?: () => FurnitureAsset[];
    /** Reload furniture and send it to every office (after Freebuff made something). */
    reloadFurniture?: () => Promise<void>;
    sprites?: () => Map<string, string[][]> | undefined;
  },
): void {
  const { store, runtime, ptyManager, privileged } = deps;
  const roster = new StaffRoster(store, runtime, ptyManager);
  roster.seatAll();
  const chat = new AiOfficeChat(roster, runtime, store, ptyManager);
  registerBuildRoutes(app, {
    store,
    privileged,
    furniture: deps.furniture ?? (() => []),
    reloadFurniture: deps.reloadFurniture,
    sprites: deps.sprites,
    // What the plain parser doesn't understand, a chat AI reads (Nvidia first: it has the biggest quota).
    ask: async (system, user) => {
      // The chef (chosen in the project chat) reads it; else Nvidia, else the first.
      const ps = chat.participants();
      const boss = chef.chef();
      const m = ps.find((p) => p.id === boss?.id) ?? ps.find((p) => /nvidia/i.test(`${p.name} ${p.id}`)) ?? ps[0];
      if (!m) return { error: 'ingen chatt-AI sitter i kontoret' };
      return { ...(await chat.ask(m.id, system, user)), who: m.name };
    },
  });
  /**
   * A coder working in the project's own folder: the one asked for when it
   * already sits there, else one of the same AI that does, else a new one
   * started there (named "<Namn>-<projekt>"). A coder only reliably writes in
   * the folder its terminal runs in — Freebuff wrote Snake into Farm.
   */
  const placing = new Map<string, Promise<{ agentId: number; name: string }>>();
  /** Skip Permissions for a project's coders: the project's own choice, else the office-wide setting. */
  const bypassFor = (project: string): boolean => projectSettings(project).skipPermissions ?? deps.bypassPermissions?.() ?? false;

  const placeCoder = (project: string, coder: { agentId: number; name: string }) => {
    // Two parts at once must not start two copies of the same AI in one folder.
    const key = `${coderOf(coder.agentId)?.ai ?? coder.agentId}|${path.resolve(project).toLowerCase()}`;
    const running = placing.get(key);
    if (running) return running;
    const p = placeCoderNow(project, coder).finally(() => placing.delete(key));
    placing.set(key, p);
    return p;
  };
  const placeCoderNow = async (
    project: string,
    coder: { agentId: number; name: string },
  ): Promise<{ agentId: number; name: string }> => {
    const saved = coderOf(coder.agentId);
    if (!saved || path.resolve(saved.directoryPath).toLowerCase() === path.resolve(project).toLowerCase()) return coder;
    const live = (id: number) => !!store.get(id) && !!ptyManager?.get(id) && !ptyManager.get(id)!.hasExited;
    const existing = codersIn(saved.ai, project).find(live);
    if (existing !== undefined) return { agentId: existing, name: store.get(existing)?.agentName ?? coder.name };
    if (!ptyManager || !deps.claudeProvider) return coder;
    const projectName = listDirectories([]).find((d) => d.path === project)?.name ?? path.basename(project);
    const name = `${coder.name.split(/-| · /)[0].trim()}-${projectName}`.slice(0, 40);
    const id = hireCoder(
      { store, runtime, ptyManager, claudeProvider: deps.claudeProvider, bypassPermissions: bypassFor(project) },
      saved.ai,
      project,
      name,
      true, // temporary: closed when idle, not brought back on restart
    );
    if (id === null) return coder;
    chat.projectNote(project, 'System', `${name} startar i projektmappen (${coder.name} jobbar i en annan mapp)…`);
    // A fresh CLI needs a moment before it takes input.
    await new Promise((r) => setTimeout(r, saved.ai === 'claude' ? 8000 : 12000));
    return { agentId: id, name };
  };

  /** What each coder is good at, for the chef's plan (and how much it has left). */
  const CODER_STRENGTHS: Record<string, string> = {
    claude: 'starkast: svåra delar, spellogik, arkitektur, buggar som andra inte löser',
    copilot: 'bra på att fixa, testa och förbättra befintlig kod, granska och städa',
    freebuff: 'snabb och gratis: tydligt avgränsade delar, UI, grafik med canvas/CSS, enklare funktioner',
    fcc: 'gratis via NVIDIA: enklare uppgifter, text, README, små ändringar',
  };
  /** A coder that hit its quota (seen in its terminal), and until when. */
  const outOfQuota = new Map<string, number>();
  const aiOf = (agentId: number) => coderOf(agentId)?.ai ?? store.get(agentId)?.providerId ?? '';
  const claudeLeft = (): number | null => {
    const win = usageLimitsMessage('claude').fiveHour;
    if (!win) return null;
    return win.resetsAt * 1000 <= Date.now() ? 1 : Math.max(0, (100 - win.usedPercentage) / 100);
  };
  const coderAbout = (ai: string, agentId: number): string => {
    const left = ai === 'claude' ? claudeLeft() : null;
    const out = (outOfQuota.get(ai) ?? 0) > Date.now();
    return `${CODER_STRENGTHS[ai] ?? 'kodare'}${left !== null ? `; ${Math.round(left * 100)} % kvar av kvoten` : ''}${out ? '; KVOTEN ÄR SLUT just nu' : ''}${agentId ? '' : ''}`;
  };
  const coderCanWork = (agentId: number): boolean => {
    const ai = aiOf(agentId);
    if ((outOfQuota.get(ai) ?? 0) > Date.now()) return false;
    if (ai === 'claude') {
      const left = claudeLeft();
      if (left !== null && left < 0.05) return false;
    }
    return true;
  };
  /** A coder's report that says its quota or credits ran out. */
  const QUOTA_TEXT = /usage limit|rate limit|quota|out of credits|insufficient credits|limit reached|reached your .*limit|5-hour limit|weekly limit|kvot/i;

  /** The newest jobs for HQ's task cards, without the full prompts (they were 300 kB every 2 s). */
  const slimJobs = (): Record<string, Partial<Job>> =>
    Object.fromEntries(
      Object.values(jobs.all())
        .sort((a, b) => b.sentAt - a.sentAt)
        .slice(0, HQ_JOBS_SENT)
        .map((j) => {
          const rest: Partial<Job> = { ...j };
          delete rest.prompt;
          return [
            j.taskId,
            { ...rest, summary: j.summary?.slice(0, 2500), files: j.files?.slice(0, 2500) },
          ];
        }),
    );
  const coderName = (agentId: number) => store.get(agentId)?.agentName || `Kodare #${agentId}`;
  // A coder's finished job is reported in its project's chat.
  const jobs = new JobTracker(store, ptyManager, (job) => {
    // Its quota ran out (it says so in its report): its AI rests for an hour.
    if (job.summary && QUOTA_TEXT.test(job.summary) && job.empty !== false) {
      outOfQuota.set(aiOf(job.agentId), Date.now() + 60 * 60_000);
    }
    if (job.discussion) {
      discussions.onJobFinished(job);
      return;
    }
    if (job.talk && job.project) {
      void onTalkAnswered(job);
      return;
    }
    if (!job.project) return;
    void autopilot.onJobFinished(job);
    const parts = [
      `Klar med "${job.title}".`,
      job.summary ? job.summary : '',
      job.files ? `Ändrade filer:\n${job.files}` : '',
    ].filter(Boolean);
    chat.projectNote(job.project, coderName(job.agentId), parts.join('\n\n'));
  }, (job, question) => {
    // A coder asks before it acts: only the VD can answer (in its terminal).
    const where = job.project ?? '';
    const text =
      `⏸️ ${coderName(job.agentId)} väntar på ditt svar i sin terminal: "${question}". ` +
      'Klicka på dess kort, läs frågan och svara (t.ex. 1 = Ja). Jobbet fortsätter sen av sig självt. ' +
      'Vill du slippa frågorna: slå på Skip Permissions i Inställningar och starta om kodaren.';
    if (where) chat.projectNote(where, 'System', text);
  });
  const discussions = new CoderDiscussions(jobs, (project, from, text) => chat.projectNote(project, from, text));
  const autopilot = new Autopilot({
    jobs,
    note: (project, from, text) => chat.projectNote(project, from, text),
    ask: (staffId, system, user, opts) => chat.ask(staffId, system, user, opts),
    review: (job, staffId) => reviewJob(job, staffId),
    place: (project, coder) => placeCoder(project, coder),
    history: (project) =>
      chat
        .projectLog(project, 40)
        .filter((e) => e.from !== 'System')
        .slice(-16)
        .map((e) => `${e.from}: ${e.text.replace(/\s+/g, ' ').slice(0, 500)}`)
        .join('\n'),
    team: (project) => {
      const crew = officeCrew(project);
      const chosen = chosenNames(project, crew);
      const ready = new Set(chat.participants().map((m) => m.id));
      const chatCrew = crew.filter((c) => c.member && ready.has(c.member.id));
      const pickedChat = chatCrew.filter((c) => isChosen(c, chosen));
      // The chef plans: first among the chat AIs.
      const boss = chef.chef();
      const chatAis = (pickedChat.length ? pickedChat : chatCrew)
        .map((c) => ({ id: c.member!.id, name: c.name }))
        .sort((a, b) => (a.id === boss?.id ? -1 : b.id === boss?.id ? 1 : 0));
      if (boss && !chatAis.some((c) => c.id === boss.id)) chatAis.unshift(boss);
      // Coders: those chosen for the project, else every coder in the office.
      const allCoders = crew.filter((c) => c.kind === 'coder' && c.canSend);
      const picked = allCoders.filter((c) => isChosen(c, chosen));
      return {
        chatAis,
        coders: (picked.length ? picked : allCoders).map((c) => ({
          agentId: c.agentId,
          name: c.name,
          about: coderAbout(c.ai, c.agentId),
        })),
      };
    },
    canWork: (coder) => coderCanWork(coder.agentId),
  });
  // The chef: a chat AI that checks each busy project now and then.
  const chef = new Chef({
    store,
    chatAis: () => chat.participants().map((m) => ({ id: m.id, name: m.name })),
    ask: (staffId, system, user) => chat.ask(staffId, system, user),
    note: (project, from, text) => chat.projectNote(project, from, text),
    projectLog: (project) => chat.projectLog(project, 200),
    jobs: () => jobs.all(),
    autopilot: (project) => autopilot.view(project),
  });
  app.addHook('onClose', async () => chef.dispose());

  app.post('/api/aioffice/chef', async (request, reply) => {
    if (!privileged(request, reply)) return;
    chef.set(body(request));
    reply.send({ ok: true });
  });

  app.post('/api/aioffice/chef/run', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(body(request).project);
    // Answers at once; the report lands in the project chat.
    void chef.run(dir).then((r) => {
      if (dir && r.error) chat.projectNote(dir, 'System', `Chefen kunde inte kolla: ${r.error}`);
    });
    reply.send({ ok: true });
  });

  // Every project the office made gets its room (projects from before rooms
  // existed included), a moment after start so the layout file is in place.
  const roomsAtStart = setTimeout(() => {
    const desktop = path.join(os.homedir(), 'Desktop');
    const base = path.resolve(path.join(fs.existsSync(desktop) ? desktop : os.homedir(), 'AI-Projekt')).toLowerCase();
    let last: RoomChange | null = null;
    for (const d of listDirectories([])) {
      if (path.dirname(path.resolve(d.path)).toLowerCase() !== base) continue;
      last = ensureRoom(d.path, d.name) ?? last;
    }
    if (last) {
      store.broadcast({ type: 'areaMappingsLoaded', mappings: last.mappings });
      store.broadcast({ type: 'layoutLoaded', layout: last.layout } as never);
    }
  }, 3000);
  roomsAtStart.unref?.();

  // The project copies the office started close again once idle, so the
  // office doesn't fill up with "Freebuff-<projekt>" for every project.
  const lastBusy = new Map<number, number>();
  const reaper = setInterval(() => {
    const now = Date.now();
    const open = new Set(
      Object.values(jobs.all())
        .filter((j) => j.status === 'queued' || j.status === 'running')
        .map((j) => j.agentId),
    );
    for (const [id, agent] of store) {
      const saved = coderOf(id);
      if (!saved?.temporary) continue;
      if (open.has(id) || agent.turnActive || !lastBusy.has(id)) {
        lastBusy.set(id, now);
        continue;
      }
      if (now - (lastBusy.get(id) ?? now) < TEMP_CODER_IDLE_MS) continue;
      lastBusy.delete(id);
      const name = agent.agentName ?? `Kodare #${id}`;
      ptyManager?.dispose(id);
      runtime.closeAgent(id);
      parkCoder(id);
      chat.projectNote(saved.directoryPath, 'System', `${name} var ledig i ${TEMP_CODER_IDLE_MS / 60000} minuter och stängdes. Den startar igen när projektet får nytt jobb${saved.ai === 'claude' ? ' – i samma samtal, så den minns vad den gjort' : ''}.`);
    }
  }, 60_000);
  reaper.unref?.();
  app.addHook('onClose', async () => {
    clearInterval(reaper);
    jobs.dispose();
    discussions.dispose();
  });

  app.get('/api/aioffice', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const agents = whiteboardAgents(store, ptyManager);
    reply.send({
      staff: loadStaff().map((m) => {
        const agentId = roster.agentIdOf(m.id);
        return {
          ...m,
          hasKey: targetFor(m) !== null,
          usage: usageOf(m),
          limitNow: (() => {
            const t = targetFor(m);
            return t ? limitOf(m, t.baseUrl) : null;
          })(),
          dmBusy: chat.dmBusy(m.id),
          agentId: agentId ?? null,
          status: agents.find((a) => a.id === agentId)?.status ?? 'away',
        };
      }),
      agents,
      services: LLM_SERVICES,
      settings: chat.settings,
      // Project chats have their own endpoint: only the office chat, meetings and DMs here.
      log: chat.log.filter((e) => e.kind !== 'project').slice(-LOG_SENT),
      busy: chat.busy,
      meetingBusy: chat.meetingBusy,
      meeting: chat.meeting,
      projects: listDirectories([]).map((d) => ({ name: d.name, path: d.path })),
      org: loadOrg(),
      jobs: slimJobs(),
      chef: { ...chef.settings, chefName: chef.chef()?.name ?? null, intervals: CHEF_INTERVALS },
      briefs: Object.fromEntries(
        listDirectories([]).map((d) => [d.path, fs.existsSync(path.join(d.path, BRIEF_FILE))]),
      ),
    });
  });

  // ── HP bars: what each agent has left, for the labels over the heads ──
  app.get('/api/aioffice/usage', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const out: Record<number, { left: number; label: string }> = {};
    for (const m of loadStaff()) {
      const agentId = roster.agentIdOf(m.id);
      const u = agentId !== undefined ? usageOf(m) : null;
      if (agentId !== undefined && u) out[agentId] = u;
    }
    // Claude Code: the plan's 5-hour window from the usage bars (status line).
    const claude = usageLimitsMessage('claude');
    const win = claude.fiveHour;
    if (win) {
      const reset = win.resetsAt * 1000;
      const left = reset <= Date.now() ? 1 : Math.max(0, Math.min(1, (100 - win.usedPercentage) / 100));
      const mins = Math.max(0, Math.round((reset - Date.now()) / 60000));
      const label = `${Math.round(left * 100)}% kvar av 5-timmarsgränsen${reset > Date.now() ? ` (nollställs om ${mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`})` : ''}`;
      for (const [id, agent] of store) {
        if ((agent.providerId ?? 'claude') === 'claude' && agent.leadAgentId === undefined) out[id] = { left, label };
      }
    }
    reply.send(out);
  });

  // ── Jobs: a board task sent to a coder, with undo and a report ──
  app.post('/api/aioffice/job/send', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    if (typeof b.taskId !== 'string' || typeof b.agentId !== 'number' || typeof b.text !== 'string') {
      reply.code(400).send({ error: 'taskId, agentId och text behövs' });
      return;
    }
    const result = await jobs.send({
      taskId: b.taskId.slice(0, 64),
      agentId: b.agentId,
      title: typeof b.title === 'string' ? b.title : b.text,
      text: b.text.slice(0, 6000),
      project: typeof b.project === 'string' ? b.project : undefined,
    });
    const dir = knownProject(b.project);
    if (result.sent && dir) {
      chat.projectNote(dir, 'System', `Uppgift skickad till ${coderName(b.agentId)}: ${typeof b.title === 'string' ? b.title : b.text}`);
    }
    reply.send(result);
  });

  app.post<{ Params: { id: string } }>('/api/aioffice/job/:id/undo', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const result = await jobs.undo(request.params.id);
    reply.code(result.ok ? 200 : 400).send(result);
  });

  /** A chat AI reviews a finished job (its diff, the brief, the coder's summary). */
  const reviewJob = async (job: Job, staffId: string): Promise<{ text?: string; error?: string }> => {
    const diff = await jobs.diff(job.taskId);
    const brief = job.project ? readBrief(job.project).slice(0, 4000) : '';
    // An autopilot part: judged by its own task and the VD's goal, which go before the brief.
    const auto = job.project ? autopilot.view(job.project) : null;
    const part = auto?.parts.find((p) => p.taskId === job.taskId);
    const answer = await chat.ask(
      staffId,
      'Du granskar en kodares arbete åt VD. Var konkret: vad ser bra ut, vilka buggar eller risker ser du, ' +
        'och vad bör fixas innan det godkänns. Bedöm BARA det den här uppgiften bad om: kräv inte saker som hör till senare delar eller som ingen bett om. ' +
        'VD:ns mål och uppgiften går före projektbriefen – säger de en annan teknik än briefen (t.ex. HTML5 i stället för Godot) gäller målet. ' +
        'Avsluta med en rad: "Bedömning: Godkänn" eller "Bedömning: Fixa först".',
      [
        auto ? `VD:ns mål: ${auto.goal}${auto.brief ? `\nTeknik enligt planen: ${auto.brief}` : ''}` : '',
        part ? `Den här delen (${part.id}/${auto!.parts.length}): ${part.title} – ${part.detail}` : '',
        `Uppgift: ${job.title}`,
        brief ? `Projektbrief:\n${brief}` : '',
        job.summary ? `Kodarens sammanfattning:\n${job.summary}` : '',
        job.files ? `Ändrade filer:\n${job.files}` : '',
        diff ? `Ändringarna (git diff):\n${diff}` : 'Inga kodändringar att visa.',
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
    if (answer.text) {
      const by = loadStaff().find((m) => m.id === staffId)?.name ?? 'Granskare';
      jobs.setReview(job.taskId, { by, text: answer.text, at: Date.now() });
    }
    return answer;
  };

  app.post<{ Params: { id: string } }>('/api/aioffice/job/:id/review', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const job = jobs.get(request.params.id);
    const staffId = body(request).staffId;
    if (!job || typeof staffId !== 'string') {
      reply.code(400).send({ error: 'okänd uppgift eller granskare' });
      return;
    }
    const result = await reviewJob(job, staffId);
    if (!result.text) {
      reply.code(400).send({ error: result.error ?? 'inget svar' });
      return;
    }
    reply.send({ ok: true });
  });

  // ── Project chat: the VD, the project's chat AIs and the coders' reports ──
  app.get<{ Querystring: { project?: string; known?: string } }>('/api/aioffice/project/chat', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(request.query.project);
    if (!dir) {
      reply.code(404).send({ error: 'okänt projekt' });
      return;
    }
    reply.send({
      // "known" = the newest line the page already has: unchanged → no log resent.
      log: (() => {
        const log = chat.projectLog(dir);
        const last = log[log.length - 1];
        return last && request.query.known === `${last.id}:${log.length}` ? null : log;
      })(),
      busy: chat.projectBusy(dir),
      ...meetingView(dir),
      discussion: discussions.view(dir),
      autopilot: (() => {
        const a = autopilot.view(dir);
        return a ? { ...a, log: (a.log ?? []).slice(-80) } : null;
      })(),
    });
  });

  /** Everyone in the office the project chat can address: chat AIs and coders. */
  /**
   * Everyone a project's chat can address: its chat AIs, and one coder per AI
   * (Claude, Freebuff, Copilot …) — the one working in the project's folder
   * when there is one, else the AI's first coder (placeCoder starts one there
   * when it gets work). Other projects' copies ("Freebuff-Snake-test") stay out.
   * `aliases`: every office name of that AI, so a choice saved as "Freebuff"
   * still means the project's own copy.
   */
  const officeCrew = (project?: string) => {
    const staffByAgent = new Map(
      loadStaff().flatMap((m) => {
        const id = roster.agentIdOf(m.id);
        return id === undefined ? [] : [[id, m] as const];
      }),
    );
    const all = whiteboardAgents(store, ptyManager)
      .filter((a) => staffByAgent.has(a.id) || a.canSend)
      .map((a) => {
        const member = staffByAgent.get(a.id);
        const saved = member ? undefined : coderOf(a.id);
        return {
          agentId: a.id,
          name: member?.name ?? a.agentName ?? a.name,
          kind: member ? ('chat' as const) : ('coder' as const),
          member,
          canSend: a.canSend,
          ai: member ? `chat:${member.id}` : (saved?.ai ?? store.get(a.id)?.providerId ?? `agent:${a.id}`),
          dir: saved?.directoryPath,
          aliases: [] as string[],
        };
      });
    const byAi = new Map<string, typeof all>();
    for (const c of all) byAi.set(c.ai, [...(byAi.get(c.ai) ?? []), c]);
    const inProject = (c: (typeof all)[number]) =>
      !!project && !!c.dir && path.resolve(c.dir).toLowerCase() === path.resolve(project).toLowerCase();
    const out: typeof all = [];
    for (const group of byAi.values()) {
      const aliases = group.map((c) => c.name);
      if (!project || group[0].kind === 'chat') {
        for (const c of group) out.push({ ...c, aliases });
        continue;
      }
      const here = group.filter(inProject);
      if (here.length > 1) {
        // Several of one AI in the project (Claude, Claude2): each its own member,
        // the first also answering to the AI's other names (@Claude).
        const others = new Set(here.slice(1).map((c) => c.name));
        here.forEach((c, i) => out.push({ ...c, aliases: i === 0 ? aliases.filter((n) => !others.has(n)) : [c.name] }));
        continue;
      }
      const pick = here[0] ?? group.find((c) => !c.dir || !/-/.test(c.name)) ?? group[0];
      out.push({ ...pick, aliases });
    }
    return out;
  };
  const isChosen = (c: { aliases: string[]; name: string }, chosen: Set<string>) =>
    [c.name, ...c.aliases].some((n) => chosen.has(n.toLowerCase()));
  const chosenNames = (project: string, crew: Array<{ aliases: string[]; name: string }>) =>
    new Set(projectMembers(project, crew.flatMap((c) => [c.name, ...c.aliases])).map((n) => n.toLowerCase()));

  app.get<{ Querystring: { project?: string } }>('/api/aioffice/project/members', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(request.query.project);
    if (!dir) {
      reply.code(404).send({ error: 'okänt projekt' });
      return;
    }
    const crew = officeCrew(dir);
    const chosen = chosenNames(dir, crew);
    reply.send({
      crew: crew.map((c) => ({ name: c.name, kind: c.kind, chosen: isChosen(c, chosen) })),
    });
  });

  app.post('/api/aioffice/project/members', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    if (!dir || !Array.isArray(b.names)) {
      reply.code(400).send({ error: 'projekt och namn behövs' });
      return;
    }
    saveProjectMembers(dir, b.names.filter((n): n is string => typeof n === 'string'));
    reply.send({ ok: true });
  });

  // ── Per-project settings (Skip Permissions) ──
  app.get<{ Querystring: { project?: string } }>('/api/aioffice/project/settings', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(request.query.project);
    if (!dir) return reply.code(400).send({ error: 'okänt projekt' });
    reply.send({ ...projectSettings(dir), office: deps.bypassPermissions?.() ?? false, effective: bypassFor(dir) });
  });
  app.post('/api/aioffice/project/settings', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    if (!dir) return reply.code(400).send({ error: 'okänt projekt' });
    const skip = b.skipPermissions === true ? true : b.skipPermissions === false ? false : undefined;
    saveProjectSettings(dir, { skipPermissions: skip });
    reply.send({ ok: true, effective: bypassFor(dir) });
  });

  // ── "Skapa kod-prompt": the chat's decision as one prompt a coder can run ──
  /** Who writes it: the chat AI whose role says Prompt-arkitekt, else the chef, else the first. */
  const promptWriter = (): ApiStaffMember | undefined => {
    const people = chat.participants();
    return (
      people.find((m) => /prompt-?arkitekt/i.test(m.role ?? '')) ??
      people.find((m) => m.id === chef.chef()?.id) ??
      people[0]
    );
  };
  app.post('/api/aioffice/project/codeprompt', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    if (!dir) return reply.code(400).send({ error: 'okänt projekt' });
    const writer = promptWriter();
    if (!writer) return reply.code(400).send({ error: 'ingen chatt-AI kan skriva prompten (saknar nyckel?)' });
    const wish = typeof b.text === 'string' ? b.text.trim().slice(0, 2000) : '';
    const history = chat
      .projectLog(dir, 40)
      .map((e) => `${e.from}: ${e.text.slice(0, 1500)}`)
      .join('\n');
    const system =
      'Du är teknisk projektledare och prompt-arkitekt för AI-kodverktyg (Claude Code m.fl.). Ta projektchattens senaste beslut ' +
      'och gör om det till EN exakt, fristående uppgift som en kod-AI kan utföra direkt. Hitta inte på beslut som inte tagits; ' +
      'är inget beslutat, ta det nästa steget som PROJEKT.md pekar på. Följ projektets regler i PROJEKT.md. Svara EXAKT i detta format och inget annat:\n' +
      '### AKTUELLT UPPDRAG\n<2–5 rader: mål och krav, som ska stå under "Aktuellt uppdrag" i PROJEKT.md>\n' +
      '### KOD-PROMPT\n```text\nLäs PROJEKT.md i projektets rotmapp för full kontext och följ dess regler. Ditt uppdrag nu är att ' +
      '<uppdraget: exakta filnamn, funktioner och acceptanskriterier>. När du är klar: uppdatera "## Status" och "## Nästa steg" i PROJEKT.md.\n```';
    const user =
      `PROJEKT.md:\n${readBrief(dir).slice(0, 6000) || '(finns inte än)'}\n\nProjektchatten (senaste):\n${history || '(tom)'}` +
      (wish ? `\n\nVD vill att prompten gäller: ${wish}` : '');
    const answer = await chat.ask(writer.id, system, user, { timeoutMs: 180_000 });
    if (!answer.text) return reply.code(502).send({ error: answer.error ?? `${writer.name} svarade inte` });
    const text = answer.text;
    const block = /```(?:text)?\s*\n([\s\S]*?)```/.exec(text);
    const prompt = (block ? block[1] : text.split(/###\s*KOD-PROMPT/i)[1] ?? text).trim();
    const mission = (/###\s*AKTUELLT UPPDRAG\s*\n([\s\S]*?)(?=###|```|$)/i.exec(text)?.[1] ?? '').trim();
    chat.projectNote(dir, writer.name, `📝 Kod-prompt:\n\n${prompt}`, writer.id);
    reply.send({ ok: true, by: writer.name, prompt, mission });
  });

  /** Puts the code prompt's mission under "## Aktuellt uppdrag" in PROJEKT.md (replacing the old one). */
  app.post('/api/aioffice/project/mission', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    const mission = typeof b.text === 'string' ? b.text.trim().slice(0, 3000) : '';
    if (!dir || !mission) return reply.code(400).send({ error: 'projekt och text behövs' });
    const brief = readBrief(dir);
    const section = `## Aktuellt uppdrag\n${mission}\n`;
    const at = /^##\s*Aktuellt uppdrag[^\n]*\n[\s\S]*?(?=^##\s|(?![\s\S]))/m;
    writeBrief(dir, at.test(brief) ? brief.replace(at, `${section}\n`) : `${brief.trimEnd()}\n\n${section}`);
    reply.send({ ok: true });
  });

  // ── The project's own terminals: list, add one, close one ──
  /** Every office terminal running in `dir`: remembered coders and agents started there with +. */
  const terminalsIn = (dir: string): number[] => {
    const want = path.resolve(dir).toLowerCase();
    const ids = new Set(codersInFolder(dir));
    for (const [id, agent] of store) {
      if (agent.projectDir && path.resolve(agent.projectDir).toLowerCase() === want) ids.add(id);
    }
    return [...ids].filter((id) => !!store.get(id) && !!ptyManager?.get(id) && !ptyManager.get(id)!.hasExited);
  };
  /** The AIs the VD can add to a project, and the name each gets there. */
  const PROJECT_AIS: Record<CoderAi, string> = {
    claude: 'Claude',
    copilot: 'Copilot',
    freebuff: 'Freebuff',
    fcc: 'Nvidia-kod',
  };

  app.get<{ Querystring: { project?: string } }>('/api/aioffice/project/agents', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(request.query.project);
    if (!dir) return reply.code(400).send({ error: 'okänt projekt' });
    const chosen = chosenNames(dir, officeCrew(dir));
    const agents = terminalsIn(dir).map((id) => {
      const agent = store.get(id)!;
      const saved = coderOf(id);
      const name = agent.agentName ?? `Kodare #${id}`;
      return {
        agentId: id,
        name,
        ai: saved?.ai ?? agent.providerId,
        temporary: !!saved?.temporary,
        working: !!agent.turnActive,
        chosen: chosen.has(name.toLowerCase()),
      };
    });
    reply.send({ agents, ais: Object.entries(PROJECT_AIS).map(([ai, label]) => ({ ai, label })) });
  });

  app.post('/api/aioffice/project/agents/add', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    const ai = b.ai as CoderAi;
    if (!dir || typeof ai !== 'string' || !(ai in PROJECT_AIS)) {
      reply.code(400).send({ error: 'projekt och AI behövs' });
      return;
    }
    if (!ptyManager || !deps.claudeProvider) {
      reply.code(503).send({ error: 'terminaler är inte tillgängliga' });
      return;
    }
    // A name of its own in the project, so "@Namn" and "prata bara med" reach exactly it.
    const taken = new Set(terminalsIn(dir).map((id) => (store.get(id)?.agentName ?? '').toLowerCase()));
    const base = PROJECT_AIS[ai];
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}${n}`;
    const id = hireCoder(
      { store, runtime, ptyManager, claudeProvider: deps.claudeProvider, bypassPermissions: bypassFor(dir) },
      ai,
      dir,
      name,
    );
    if (id === null) {
      reply.code(500).send({ error: `${base} kunde inte startas` });
      return;
    }
    chat.projectNote(dir, 'System', `${name} har gått med i projektet (egen terminal i projektmappen).`);
    reply.send({ ok: true, agentId: id, name });
  });

  app.post('/api/aioffice/project/agents/remove', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    const id = typeof b.agentId === 'number' ? b.agentId : NaN;
    if (!dir || !terminalsIn(dir).includes(id)) {
      reply.code(400).send({ error: 'agenten jobbar inte i det här projektet' });
      return;
    }
    const name = store.get(id)?.agentName ?? `Kodare #${id}`;
    // The whole process tree on Windows, or its child keeps running (and the folder busy).
    const pid = ptyManager?.get(id)?.pid;
    if (pid && process.platform === 'win32') {
      await new Promise<void>((resolve) =>
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()),
      );
    }
    ptyManager?.dispose(id);
    runtime.closeAgent(id);
    forgetCoder(id);
    const crew = officeCrew(dir);
    saveProjectMembers(
      dir,
      projectMembers(dir, crew.flatMap((c) => [c.name, ...c.aliases])).filter((n) => n.toLowerCase() !== name.toLowerCase()),
    );
    chat.projectNote(dir, 'System', `${name} har lämnat projektet (terminalen stängd).`);
    reply.send({ ok: true });
  });

  // ── Teammöte: the chosen coders and chat AIs as one team, in three steps ──
  // 1. Idéer: everyone proposes (coders read the code first).
  // 2. Granskning: everyone comments on the others' proposals – nothing decided yet.
  // 3. Förslag till plan: the prompt architect (or chef) merges it into one plan
  //    the VD approves with 🚀 Bygg (or answers with changes).
  // Coders write their answer to a file in the project's .aioffice folder: read
  // off the terminal screen it came back as old output or a "📄 3 735 chars" paste.
  type Talker = { name: string; agentId: number; aliases: string[] };
  const talks = new Map<
    string,
    {
      project: string;
      projectName: string;
      text: string;
      step: 1 | 2;
      left: number;
      answerers: ApiStaffMember[];
      talkers: Talker[];
      /** Each coder's state in the current step, for the "who is thinking" line. */
      state: Map<string, { state: 'tänker' | 'väntar' | 'svarat' | 'svarade inte'; since: number }>;
    }
  >();
  /** Projects whose meeting summary is being written. */
  const summing = new Map<string, string>();
  /** The meeting and thinking status shown above the project chat. */
  const meetingView = (dir: string) => {
    const t = [...talks.values()].find((x) => x.project === dir);
    const writer = summing.get(dir);
    return {
      thinking: chat.projectThinking(dir),
      meeting: t
        ? { step: t.step, coders: [...t.state].map(([name, s]) => ({ name, ...s })) }
        : writer
          ? { step: 3, writer, coders: [] }
          : null,
    };
  };
  /** The team's latest plan per project: 🚀 Bygg with an empty box builds it. */
  const teamPlans = new Map<string, { plan: string; at: number }>();
  const TEAM_PLAN_MAX_AGE_MS = 24 * 60 * 60_000;
  const STEP_NAMES = { 1: 'idéer', 2: 'granskning' } as const;
  const answerFile = (dir: string, taskId: string) => path.join(dir, OFFICE_DIR, 'team', `${taskId}.md`);
  const quiet = async (dir: string, maxMs: number) => {
    for (const end = Date.now() + maxMs; chat.projectBusy(dir) && Date.now() < end; ) {
      await new Promise((r) => setTimeout(r, 2000));
    }
  };
  const teamLog = (dir: string, lines = 30) =>
    chat
      .projectLog(dir, lines)
      .filter((e) => e.from !== 'System')
      .map((e) => `${e.from}: ${e.text.replace(/\s+/g, ' ').slice(0, 1500)}`)
      .join('\n\n');

  async function askCoders(batch: string, step: 1 | 2): Promise<void> {
    const t = talks.get(batch);
    if (!t) return;
    const dir = t.project;
    t.left = t.talkers.length;
    t.state.clear();
    // The conversation so far goes in a file: a long pasted prompt stalls some CLIs.
    const context = path.join(dir, OFFICE_DIR, 'team', `${batch}-steg${step}-samtalet.md`);
    try {
      fs.mkdirSync(path.dirname(context), { recursive: true });
      fs.writeFileSync(context, `# Teammöte – ${t.projectName}\n\nVD:s önskan: ${t.text}\n\n## Samtalet hittills\n\n${teamLog(dir)}\n`);
    } catch (err) {
      console.error('[Pixel Agents] AI Office team context:', err);
    }
    const team = [...t.answerers.map((m) => m.name), ...t.talkers.map((c) => c.name)];
    const reached = new Set<number>();
    for (const asked of t.talkers) {
      const coder = { ...asked, ...(await placeCoder(dir, asked)) };
      if (reached.has(coder.agentId)) {
        t.left--;
        continue;
      }
      reached.add(coder.agentId);
      const taskId = `${batch}-s${step}-${coder.agentId}`;
      const file = answerFile(dir, taskId);
      const ask =
        step === 1
          ? 'Kom med dina idéer: vad som måste finnas, i vilken ordning det ska byggas (det minsta först) och vad i den nuvarande koden som hjälper eller stjälper. Konkret: filer, funktioner, vad som är svårt.'
          : 'Granska teamets förslag i filen: vad är bäst, vad skulle du ändra eller ta bort, saknas något, och vad är svårt i koden? Håll med eller säg emot – det är inte bestämt än.';
      const sent = await jobs.send({
        taskId,
        agentId: coder.agentId,
        title: `Teammöte (${STEP_NAMES[step]}): ${t.text.slice(0, 100)}`,
        text:
          `TEAMMÖTE – KODA INTE och ändra inga projektfiler. Du är ${coder.name} i ett team med ${team.filter((n) => n !== coder.name).join(', ')}. ` +
          `Läs ${context} (VD:s önskan och samtalet) och gärna koden. ${ask} ` +
          `Skriv ditt svar (5–12 meningar, svenska) i filen ${file} – bara den filen.`,
        project: dir,
        talk: batch,
      });
      if (!sent.sent) {
        chat.projectNote(dir, 'System', `${coder.name} kunde inte vara med (ingen terminal).`);
        t.state.set(coder.name, { state: 'svarade inte', since: Date.now() });
        t.left--;
      } else if (sent.queued) {
        chat.projectNote(dir, 'System', `${coder.name} jobbar med något annat – svarar när den är klar.`);
        t.state.set(coder.name, { state: 'väntar', since: Date.now() });
      } else {
        t.state.set(coder.name, { state: 'tänker', since: Date.now() });
      }
    }
    if (t.left <= 0) void nextStep(batch);
  }

  async function startTalk(dir: string, projectName: string, text: string, talkers: Talker[], answerers: ApiStaffMember[]): Promise<void> {
    const batch = `team-${Date.now().toString(36)}`;
    talks.set(batch, { project: dir, projectName, text, step: 1, left: talkers.length, answerers, talkers, state: new Map() });
    chat.projectNote(
      dir,
      'System',
      `🤝 Teammöte: 1) idéer → 2) alla granskar varandras förslag → 3) förslag till plan som du godkänner. ` +
        `${talkers.map((c) => c.name).join(', ')} läser koden och svarar – det tar några minuter.`,
    );
    await askCoders(batch, 1);
  }

  /** A coder's meeting answer: its file, else what its transcript or screen says. */
  async function talkAnswer(job: Job): Promise<string> {
    const file = job.project ? answerFile(job.project, job.taskId) : '';
    // A CLI can look idle before it has written: give the file a moment.
    for (let i = 0; i < 20 && file && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 3000));
    try {
      const text = fs.readFileSync(file, 'utf-8').trim();
      if (text) return text.slice(0, 4000);
    } catch {
      /* fall back */
    }
    const said = (job.summary ?? '').trim();
    // A screen excerpt that still shows our own prompt (the task sitting unsent
    // in its input box) is no answer.
    const flat = (x: string) => x.replace(/\s+/g, '');
    const prompt = flat(job.prompt ?? '');
    const echoes = (() => {
      const f = flat(said);
      for (let i = 0; i + 30 <= f.length; i += 15) if (prompt.includes(f.slice(i, i + 30))) return true;
      return false;
    })();
    return said && !echoes && !/TEAMMÖTE|TEAMSAMTAL|\d\s?chars\b/.test(said) ? said : '';
  }

  async function onTalkAnswered(job: Job): Promise<void> {
    const batch = job.talk ?? '';
    const said = await talkAnswer(job);
    if (said) chat.projectNote(job.project!, coderName(job.agentId), said);
    else chat.projectNote(job.project!, 'System', `${coderName(job.agentId)} svarade inte – uppgiften ligger kanske kvar oskickad i dess terminal (klicka på kortet och titta). Mötet fortsätter utan den.`);
    const t = talks.get(batch);
    // (a late answer from the idea step must not count for the review step)
    if (!t || !job.taskId.includes(`-s${t.step}-`)) return;
    t.state.set(coderName(job.agentId), { state: said ? 'svarat' : 'svarade inte', since: Date.now() });
    t.left--;
    if (t.left <= 0) await nextStep(batch);
  }

  async function nextStep(batch: string): Promise<void> {
    const t = talks.get(batch);
    if (!t) return;
    const dir = t.project;
    await quiet(dir, 4 * 60_000);
    if (t.step === 1) {
      t.step = 2;
      // The chat AIs review everything said, then the coders review it too.
      if (t.answerers.length) {
        chat.projectSay(dir, t.projectName, 'Steg 2 – granskning: kommentera varandras förslag (även kodarnas).', t.answerers, readBrief(dir), {
          from: 'System',
          coders: t.talkers.map((c) => c.name),
          stage:
            'TEAMMÖTE, steg 2 (granskning): läs ALLA förslag ovan, även kodarnas. Säg vad du tycker är bäst, vad du skulle ändra eller ta bort och vad som saknas – nämn vem du svarar. ' +
            'Bestäm INGET än och skriv ingen uppgift till kodarna: en sammanfattning till VD kommer efter granskningen.',
        });
        await new Promise((r) => setTimeout(r, 3000));
        await quiet(dir, 4 * 60_000);
      }
      if (t.talkers.length) {
        chat.projectNote(dir, 'System', '🔎 Kodarna granskar nu teamets förslag.');
        await askCoders(batch, 2);
        return;
      }
    }
    talks.delete(batch);
    summing.set(dir, promptWriter()?.name ?? 'chefen');
    try {
      await proposePlan(dir, t.text);
    } finally {
      summing.delete(dir);
    }
  }

  async function proposePlan(dir: string, wish: string): Promise<void> {
    const writer = promptWriter();
    if (!writer) {
      chat.projectNote(dir, 'System', 'Teammötet är klart. Ingen chatt-AI kunde sammanfatta – tryck 🚀 Bygg så planerar chefen.');
      return;
    }
    const answer = await chat.ask(
      writer.id,
      'Teammötet är klart. Gör en sammanfattning till VD av vad teamet kom fram till: ta med det bästa från allas förslag och granskningen, ' +
        'och lämna bort det teamet avrådde från. Svara EXAKT så här, inget annat:\n' +
        '### FÖRSLAG TILL PLAN\n1. <första delen – det minsta som går att spela/prova> – <en rad om vad som ska finnas>\n2. …\n(3–7 delar, i byggordning)\n' +
        '### TEAMET ÄR OENIGT OM\n<en rad per fråga där VD behöver bestämma, eller "Inget">',
      `VD:s önskan: ${wish}\n\nPROJEKT.md:\n${readBrief(dir).slice(0, 4000) || '(finns inte)'}\n\nTeammötet:\n${teamLog(dir, 60)}`,
      { timeoutMs: 180_000 },
    );
    if (!answer.text) {
      chat.projectNote(dir, 'System', `Teammötet är klart, men ${writer.name} kunde inte sammanfatta (${answer.error ?? 'inget svar'}). Tryck 🚀 Bygg så planerar chefen.`);
      return;
    }
    teamPlans.set(dir, { plan: answer.text.trim(), at: Date.now() });
    chat.projectNote(
      dir,
      writer.name,
      `${answer.text.trim()}\n\n👉 VD: ser det bra ut? Tryck **🚀 Bygg** med tom ruta så bygger autopiloten den här planen del för del (och de andra granskar varje del). Vill du ändra något: skriv det i chatten först.`,
      writer.id,
    );
  }

  app.post('/api/aioffice/project/chat', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!dir || !text) {
      reply.code(400).send({ error: 'projekt och text behövs' });
      return;
    }
    const projectName = listDirectories([]).find((d) => d.path === dir)?.name ?? path.basename(dir);
    const crew = officeCrew(dir);
    // "@Namn ..." picks who answers. Without @, the chat AIs chosen for the chat
    // answer; coders only get what is @-addressed to them — a chat line like
    // "välj åt mig" typed into a coder's terminal is no task (Copilot asked
    // back, Freebuff did nothing).
    const mentions = [...text.matchAll(/@([\p{L}\p{N}_-]+)/gu)].map((m) => m[1].toLowerCase());
    // An exact name wins: "@Nvidia" is the chat AI, "@Nvidia-kod" the coder, "@Claude2" only Claude2.
    const named = (c: { name: string; aliases: string[] }) =>
      mentions.some((m) => {
        const exact = crew.some((x) => [x.name, ...x.aliases].some((n) => n.toLowerCase() === m));
        return [c.name, ...c.aliases].some((n) => (exact ? n.toLowerCase() === m : n.toLowerCase().startsWith(m)));
      });
    const chosen = chosenNames(dir, crew);
    const chosenChat = crew.filter((c) => c.kind === 'chat' && isChosen(c, chosen));
    const chosenCoders = crew.filter((c) => c.kind === 'coder' && isChosen(c, chosen));
    // Only coders chosen (no chat AI): talking to one agent — the message goes straight to its terminal.
    const direct = b.team !== true && !mentions.length && chosenChat.length === 0 && chosenCoders.length > 0;
    const targets = mentions.length ? crew.filter(named) : direct ? chosenCoders : chosenChat;
    const chatIds = new Set(chat.participants().map((m) => m.id));
    const answerers = targets.flatMap((c) => (c.member && chatIds.has(c.member.id) ? [c.member] : []));
    const toCoders = targets.filter((c) => c.kind === 'coder');
    if (b.team !== true && !mentions.length && !direct && chosenCoders.length) {
      // (said once per message so the VD knows why the coders stay quiet)
      chat.projectNote(dir, 'System', 'Kodarna får bara det som skickas till dem med @Namn (eller via Autopilot / Fråga alla kodare). Kryssa i "🤝 Teammöte" så är de med: alla bollar idéer, granskar varandra och du får en plan att godkänna.');
    }
    const team = b.team === true && !mentions.length;
    const talkers = team ? crew.filter((c) => c.kind === 'coder' && isChosen(c, chosen)) : [];
    const result = chat.projectSay(dir, projectName, text, answerers, readBrief(dir), {
      coders: talkers.map((c) => c.name),
      stage: talkers.length
        ? 'TEAMMÖTE, steg 1 (idéer): kom med dina egna idéer – vad som måste finnas och i vilken ordning (det minsta först) – och bygg vidare på kollegornas. ' +
          `Kodarna ${talkers.map((c) => c.name).join(', ')} läser koden och svarar efter en stund. Bestäm INGET än och skriv ingen uppgift till kodarna: alla granskar varandras förslag i steg 2, sedan får VD en plan.`
        : undefined,
    });
    if (talkers.length) void startTalk(dir, projectName, text, talkers, answerers);
    const clean = text.replace(/@([\p{L}\p{N}_-]+)\s*:?/gu, '').trim() || text;
    const reached = new Set<number>();
    for (const asked of toCoders) {
      const coder = { ...asked, ...(await placeCoder(dir, asked)) };
      if (reached.has(coder.agentId)) continue; // two names for the same terminal
      reached.add(coder.agentId);
      const sent = await jobs.send({
        taskId: `pc-${Date.now().toString(36)}-${coder.agentId}`,
        agentId: coder.agentId,
        title: clean.slice(0, 200),
        text: clean,
        project: dir,
      });
      chat.projectNote(
        dir,
        'System',
        sent.sent
          ? `${sent.queued ? `${coder.name} är upptagen – uppgiften står i kö och skickas när den är klar.` : `Skickat till ${coder.name}s terminal – svaret kommer hit när den är klar.`}${sent.gitNote ? ` (${sent.gitNote})` : ''}`
          : `${coder.name} kunde inte ta emot (ingen terminal).`,
      );
    }
    if (targets.length === 0) {
      chat.projectNote(
        dir,
        'System',
        mentions.length
          ? 'Ingen i kontoret heter så. Skriv @ och början av namnet, t.ex. @Claude eller @Nvidia.'
          : 'Ingen är vald i den här chatten – kryssa i vilka anställda som ska vara med.',
      );
    }
    reply.code(result.ok ? 200 : 400).send(result);
  });

  // Every terminal coder in the project answers, then reads the others and answers again.
  app.post('/api/aioffice/project/discuss', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!dir || !text) {
      reply.code(400).send({ error: 'projekt och fråga behövs' });
      return;
    }
    // The coders chosen for the project's chat (all of them when none is chosen).
    const crew = officeCrew(dir).filter((c) => c.kind === 'coder');
    const chosen = chosenNames(dir, crew);
    const picked = crew.filter((c) => isChosen(c, chosen));
    const coders: Array<{ agentId: number; name: string }> = [];
    for (const c of picked.length ? picked : crew) {
      const placed = await placeCoder(dir, { agentId: c.agentId, name: c.name });
      if (!coders.some((x) => x.agentId === placed.agentId)) coders.push(placed);
    }
    chat.projectNote(dir, 'VD', `Fråga till alla kodare: ${text}`);
    const result = await discussions.start(dir, text, coders, chat.settings.coderRounds);
    if (!result.ok) chat.projectNote(dir, 'System', `Kunde inte starta: ${result.error}`);
    reply.code(result.ok ? 200 : 400).send(result);
  });

  // ── Autopilot: plan → VD approves → coders build → reviews → fixes ──
  app.post('/api/aioffice/autopilot/start', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    // No goal written: build what the project chat came to.
    if (!dir) {
      reply.code(400).send({ error: 'okänt projekt' });
      return;
    }
    const written = typeof b.goal === 'string' ? b.goal.trim() : '';
    const plan = teamPlans.get(dir);
    const fresh = plan && Date.now() - plan.at < TEAM_PLAN_MAX_AGE_MS ? plan.plan : '';
    // No goal written: build the team's plan from the meeting, else what the chat came to.
    const goal =
      written ||
      (fresh
        ? `Bygg teamets plan från teammötet, del för del i den ordningen (VD har godkänt den):\n${fresh}`
        : 'Bygg det vi har kommit fram till i projektchatten.');
    if (!written && fresh) teamPlans.delete(dir);
    chat.projectNote(dir, 'VD', `Chefen, planera och bygg: ${goal}`);
    // Planning takes a while: answer now, the plan arrives in the chat.
    void autopilot.start(dir, goal).then((r) => {
      if (!r.ok && r.error !== 'ingen plan') chat.projectNote(dir, 'System', `Autopiloten startade inte: ${r.error}`);
    });
    reply.send({ ok: true });
  });

  app.post('/api/aioffice/autopilot/approve', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(body(request).project);
    const r = dir ? await autopilot.approve(dir) : { ok: false, error: 'okänt projekt' };
    reply.code(r.ok ? 200 : 400).send(r);
  });

  app.post('/api/aioffice/autopilot/stop', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(body(request).project);
    reply.send({ ok: !!dir && autopilot.stop(dir) });
  });

  app.post('/api/aioffice/autopilot/pause', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(body(request).project);
    reply.send({ ok: !!dir && autopilot.pause(dir) });
  });

  app.post('/api/aioffice/autopilot/resume', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(body(request).project);
    reply.send({ ok: !!dir && (await autopilot.resume(dir)) });
  });

  // An idea into the running plan: { project, idea } (empty: what the project chat came to lately).
  app.post('/api/aioffice/autopilot/idea', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    if (!dir) return reply.code(400).send({ error: 'okänt projekt' });
    const idea = (typeof b.idea === 'string' ? b.idea.trim() : '') || 'Det vi senast kom fram till i projektchatten.';
    if (typeof b.idea === 'string' && b.idea.trim()) chat.projectNote(dir, 'VD', `Lägg in i autopiloten: ${idea}`);
    // Answer at once: the planner takes a while, the chat tells what came of it.
    void autopilot.addIdea(dir, idea).then((r) => {
      if (!r.ok && r.error) chat.projectNote(dir, 'System', `Idén kom inte in: ${r.error}.`);
    });
    reply.send({ ok: true });
  });

  /**
   * Improve the game: the chosen chat AIs talk over what to make better (a few rounds,
   * as in the chat), then the chef turns what they came to into new parts of the plan.
   */
  app.post('/api/aioffice/autopilot/improve', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    if (!dir) return reply.code(400).send({ error: 'okänt projekt' });
    const wish = (typeof b.wish === 'string' ? b.wish.trim() : '') || 'Gör spelet bättre och roligare.';
    const crew = officeCrew(dir);
    const chosen = chosenNames(dir, crew);
    const chatIds = new Set(chat.participants().map((m) => m.id));
    const answerers = crew.filter((c) => c.kind === 'chat' && isChosen(c, chosen)).flatMap((c) => (c.member && chatIds.has(c.member.id) ? [c.member] : []));
    if (!answerers.length) return reply.code(400).send({ error: 'kryssa i minst en chatt-AI i projektchatten' });
    const projectName = listDirectories([]).find((d) => d.path === dir)?.name ?? path.basename(dir);
    const files = (() => {
      try {
        return fs.readdirSync(dir).filter((f) => !f.startsWith('.')).slice(0, 40).join(', ');
      } catch {
        return '';
      }
    })();
    const text =
      `Förbättringsrunda: ${wish}\n` +
      'Kom med 2–4 KONKRETA förbättringar var (vad, varför, ungefär hur), bygg vidare på varandras förslag och enas om de bästa. ' +
      'Håll det rimligt stort – det byggs ovanpå det som finns.' +
      (files ? ` Filer i projektet nu: ${files}.` : '');
    const result = chat.projectSay(dir, projectName, text, answerers, readBrief(dir));
    if (!result.ok) return reply.code(400).send(result);
    chat.projectNote(dir, 'System', '💬 Förbättringsrunda: de valda AI:erna bollar idéer – sen lägger chefen in det de kommit fram till i autopiloten.');
    void (async () => {
      // Wait for the talk to finish (at most 6 minutes), then build what they came to.
      const until = Date.now() + 6 * 60_000;
      await new Promise((r) => setTimeout(r, 3000));
      while (chat.projectBusy(dir) && Date.now() < until) await new Promise((r) => setTimeout(r, 3000));
      const r = await autopilot.addIdea(dir, `${wish} – bygg de förbättringar teamet just enades om i projektchatten.`, 'team');
      if (!r.ok && r.error) chat.projectNote(dir, 'System', `Förbättringarna kom inte in: ${r.error}.`);
    })();
    reply.send({ ok: true });
  });

  app.post('/api/aioffice/project/discuss/stop', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(body(request).project);
    reply.send({ ok: !!dir && discussions.stop(dir) });
  });

  // ── Project brief (PROJEKT.md in the project folder) ──
  app.get<{ Querystring: { project?: string } }>('/api/aioffice/brief', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(request.query.project);
    if (!dir) {
      reply.code(404).send({ error: 'okänt projekt' });
      return;
    }
    reply.send({ text: readBrief(dir) });
  });

  app.post('/api/aioffice/brief', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const dir = knownProject(b.project);
    if (!dir || typeof b.text !== 'string') {
      reply.code(400).send({ error: 'okänt projekt' });
      return;
    }
    try {
      writeBrief(dir, b.text);
      reply.send({ ok: true });
    } catch (err) {
      reply.code(500).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Live: what the coders in a project do right now, and when its files last changed ──
  app.get<{ Querystring: { project?: string } }>('/api/aioffice/live', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const dir = knownProject(request.query.project);
    if (!dir) return reply.code(400).send({ error: 'okänt projekt' });
    const active = jobs.activeIn(dir);
    const ids = new Set<number>([...active.map((j) => j.agentId), ...codersInFolder(dir)]);
    const coders = await Promise.all(
      [...ids].map(async (id) => {
        const job = active.find((j) => j.agentId === id && j.status === 'running') ?? active.find((j) => j.agentId === id);
        const agent = store.get(id);
        return {
          agentId: id,
          name: coderName(id),
          working: !!agent?.turnActive,
          tool: agent ? [...agent.activeToolStatuses.values()].pop() ?? null : null,
          job: job ? { title: job.title, status: job.status, since: job.sentAt, waiting: job.waiting ?? null, talk: !!job.talk } : null,
          lines: await jobs.screen(id, 16),
        };
      }),
    );
    // The newest change in the project's own files: the page reloads its preview on it.
    let stamp = 0;
    const walk = (d: string, depth: number) => {
      if (depth > 3) return;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.') || /^(node_modules|ai-diskussion)$/.test(e.name)) continue;
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else {
          try {
            stamp = Math.max(stamp, fs.statSync(full).mtimeMs);
          } catch {
            /* gone meanwhile */
          }
        }
      }
    };
    walk(dir, 0);
    const index = listDirectories([]).findIndex((d) => d.path === dir);
    const hasPage = fs.existsSync(path.join(dir, 'index.html'));
    reply.send({ coders, stamp, preview: index >= 0 && hasPage ? index : null });
  });

  // ── Preview: a project's files as a website ──
  //   /preview/<token>/<project index>/<file>  (the token in the path, so the
  //   page's own relative links to its CSS, JS and images keep working)
  const PREVIEW_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
    '.pck': 'application/octet-stream',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/plain; charset=utf-8',
  };
  app.get<{ Params: { token: string; proj: string; '*': string } }>(
    '/preview/:token/:proj/*',
    async (request, reply) => {
      if (!deps.previewAllowed?.(request.params.token, request.headers.host)) {
        reply.code(401).send('Saknar behörighet');
        return;
      }
      const project = listDirectories([])[Number(request.params.proj)];
      if (!project) {
        reply.code(404).send('Okänt projekt');
        return;
      }
      const root = path.resolve(project.path);
      let rel = request.params['*'] || '';
      let file = path.resolve(root, rel);
      if (file !== root && !file.startsWith(root + path.sep)) {
        reply.code(403).send('Utanför projektet');
        return;
      }
      if (rel.split(/[\\/]/).some((part) => part.startsWith('.'))) {
        reply.code(404).send('Hittades inte');
        return;
      }
      try {
        if (fs.statSync(file).isDirectory()) {
          rel = path.join(rel, 'index.html');
          file = path.join(file, 'index.html');
        }
        const data = fs.readFileSync(file);
        reply
          .header('Cache-Control', 'no-store')
          .type(PREVIEW_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream')
          .send(data);
      } catch {
        reply
          .code(404)
          .type('text/html; charset=utf-8')
          .send(
            `<body style="font-family:system-ui;background:#1e1e2e;color:#ddd;padding:40px">` +
              `<h2>Hittade inte ${rel ? rel.replace(/[<>&]/g, '') : 'index.html'}</h2>` +
              `<p>Projektet <b>${project.name.replace(/[<>&]/g, '')}</b> har ingen sådan fil än. ` +
              `Be en kodare skapa <code>index.html</code> i projektmappen, så syns sidan här.</p></body>`,
          );
      }
    },
  );

  // A project's org chart: levels of names, top first.
  app.post('/api/aioffice/org', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const levels = parseLevels(b.levels);
    if (typeof b.project !== 'string' || !b.project || !levels) {
      reply.code(400).send({ ok: false });
      return;
    }
    saveOrgLevels(b.project, levels);
    reply.send({ ok: true });
  });

  // A manager (chat employee) hands a task down its project's chart.
  app.post('/api/aioffice/delegate', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const project = typeof b.project === 'string' ? b.project : '';
    const managerAgentId = b.managerAgentId;
    const task = typeof b.task === 'string' ? b.task.trim().slice(0, 4000) : '';
    const staffId = typeof managerAgentId === 'number' ? roster.staffIdOfAgent(managerAgentId) : undefined;
    const manager = staffId ? loadStaff().find((m) => m.id === staffId) : undefined;
    if (!project || !task || !manager) {
      reply.code(400).send({ error: 'chefen måste vara en chatt-AI i ett projekt' });
      return;
    }
    const below = subordinatesOf(loadOrg(), project, manager.name);
    const result = await chat.delegate(manager, task, below);
    // Names → the office agents to give the work to.
    const agents = whiteboardAgents(store, ptyManager);
    const nameOf = (id: number) => store.get(id)?.agentName?.toLowerCase();
    reply.send({
      error: result.error,
      assignments: result.assignments.map((a) => {
        const agent = agents.find((x) => nameOf(x.id) === a.to.toLowerCase());
        return { ...a, agentId: agent?.id ?? null, canSend: agent?.canSend ?? false };
      }),
    });
  });

  app.post('/api/aioffice/hire', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const name = cleanName(b.name);
    const service = typeof b.service === 'string' ? b.service : '';
    const known = serviceById(service);
    const baseUrl = typeof b.baseUrl === 'string' ? b.baseUrl.trim() : '';
    const model = typeof b.model === 'string' && b.model.trim() ? b.model.trim() : known?.defaultModel;
    const apiKey = typeof b.apiKey === 'string' ? cleanApiKey(b.apiKey) : '';
    if (!name || !apiKey || !model || (!known && !(service === 'custom' && /^https?:\/\//.test(baseUrl)))) {
      reply.code(400).send({ error: 'namn, tjänst, modell och API-nyckel behövs' });
      return;
    }
    const member = roster.hire({ name, role: cleanRole(b.role), service, model, apiKey, baseUrl });
    reply.send({ id: member.id });
  });

  app.post<{ Params: { id: string } }>('/api/aioffice/staff/:id', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const ok = roster.update(request.params.id, {
      name: cleanName(b.name) ?? undefined,
      role: b.role !== undefined ? cleanRole(b.role) : undefined,
      model: typeof b.model === 'string' && b.model.trim() ? b.model.trim() : undefined,
      apiKey: typeof b.apiKey === 'string' && cleanApiKey(b.apiKey) ? cleanApiKey(b.apiKey) : undefined,
      limit: (() => {
        const l = b.limit as { calls?: unknown; period?: unknown } | undefined;
        const calls = Number(l?.calls);
        return l && Number.isFinite(calls) && calls >= 1 && (l.period === 'day' || l.period === 'total')
          ? { calls: Math.round(Math.min(calls, 10_000_000)), period: l.period }
          : undefined;
      })(),
    });
    reply.code(ok ? 200 : 404).send({ ok });
  });

  app.post<{ Params: { id: string } }>('/api/aioffice/staff/:id/seat', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const member = loadStaff().find((m) => m.id === request.params.id);
    if (!member) {
      reply.code(404).send({ ok: false });
      return;
    }
    reply.send({ agentId: roster.seat(member) });
  });

  // Its own terminal (fcc-claude) in a project folder; null takes it away.
  app.post<{ Params: { id: string } }>('/api/aioffice/staff/:id/terminal', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const raw = body(request).directoryPath;
    const known = typeof raw === 'string' ? listDirectories([]).find((d) => d.path === raw) : undefined;
    if (raw !== null && !known) {
      reply.code(400).send({ ok: false, error: 'okänt projekt' });
      return;
    }
    reply.send({ ok: roster.setTerminal(request.params.id, known ? known.path : null) });
  });

  app.delete<{ Params: { id: string } }>('/api/aioffice/staff/:id', async (request, reply) => {
    if (!privileged(request, reply)) return;
    roster.fire(request.params.id);
    reply.send({ ok: true });
  });

  app.post<{ Params: { id: string } }>('/api/aioffice/staff/:id/test', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const member = loadStaff().find((m) => m.id === request.params.id);
    const target = member ? targetFor(member) : null;
    if (!member || !target) {
      reply.send({ ok: false, error: 'ingen API-nyckel sparad' });
      return;
    }
    try {
      const text = await chatCompletion(
        target,
        [{ role: 'user', content: `Du heter ${member.name}. Säg hej till din nya VD på en kort mening, på svenska.` }],
        { maxTokens: 120 },
      );
      reply.send({ ok: true, reply: text });
    } catch (err) {
      reply.send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // The models the employee's service offers (for "Byt modell").
  app.get<{ Params: { id: string } }>('/api/aioffice/staff/:id/models', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const member = loadStaff().find((m) => m.id === request.params.id);
    const target = member ? targetFor(member) : null;
    if (!target) {
      reply.send({ models: [] });
      return;
    }
    try {
      const res = await fetch(`${target.baseUrl.replace(/\/+$/, '')}/models`, {
        headers: { Authorization: `Bearer ${cleanApiKey(target.apiKey)}` },
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json()) as { data?: Array<{ id?: unknown }> };
      const models = (data.data ?? [])
        .map((m) => (typeof m.id === 'string' ? m.id.replace(/^models\//, '') : ''))
        .filter(Boolean)
        .sort();
      reply.send({ models });
    } catch {
      reply.send({ models: [] });
    }
  });

  app.post('/api/aioffice/rename', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const name = cleanName(b.name);
    const agentId = b.agentId;
    if (!name || typeof agentId !== 'number') {
      reply.code(400).send({ ok: false });
      return;
    }
    reply.send({ ok: roster.rename(agentId, name) });
  });

  app.post('/api/aioffice/chat', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const text = body(request).text;
    reply.send(chat.post(typeof text === 'string' ? text : ''));
  });

  app.post<{ Params: { id: string } }>('/api/aioffice/dm/:id', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const text = body(request).text;
    const result = chat.dm(request.params.id, typeof text === 'string' ? text : '');
    reply.code(result.ok ? 200 : 400).send(result);
  });

  app.post('/api/aioffice/settings', async (request, reply) => {
    if (!privileged(request, reply)) return;
    chat.setSettings(body(request));
    reply.send({ settings: chat.settings });
  });

  app.post('/api/aioffice/meeting', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const staffIds = Array.isArray(b.staffIds)
      ? b.staffIds.filter((s): s is string => typeof s === 'string')
      : undefined;
    reply.send(chat.startMeeting(typeof b.topic === 'string' ? b.topic : '', staffIds));
  });

  app.post('/api/aioffice/meeting/say', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const text = body(request).text;
    const result = chat.meetingSay(typeof text === 'string' ? text : '');
    reply.code(result.ok ? 200 : 400).send(result);
  });

  app.post('/api/aioffice/meeting/decide', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const approved = body(request).approved;
    const indexes = Array.isArray(approved)
      ? approved.filter((n): n is number => Number.isInteger(n))
      : [];
    reply.send({ ideas: chat.decide(indexes) });
  });

  app.post('/api/aioffice/reset', async (request, reply) => {
    if (!privileged(request, reply)) return;
    chat.reset();
    discussions.stopAll();
    autopilot.stopAll();
    reply.send({ ok: true });
  });
}
