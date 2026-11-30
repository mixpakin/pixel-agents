import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import fastifyCors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import Fastify from 'fastify';

import { agentCreatedMessage } from './agentMessages.js';
import type { AgentRuntime } from './agentRuntime.js';
import type { AgentStateStore } from './agentStateStore.js';
import type {
  AssetCache,
  ReloadAssetsSideEffect,
  SetHooksEnabledSideEffect,
} from './clientMessageHandler.js';
import { handleClientMessage } from './clientMessageHandler.js';
import {
  HOOK_API_PREFIX,
  MAX_HOOK_BODY_SIZE,
  USAGE_API_PREFIX,
  WS_CLOSE_FORBIDDEN_ORIGIN,
  WS_CLOSE_UNAUTHORIZED,
} from './constants.js';
import { applyReportedContext } from './contextUsage.js';
import { claudeProvider, hookProviderById } from './providers/index.js';
import { registerTerminalRoutes } from './terminal/terminalRoutes.js';
import type { TerminalSessions } from './terminal/terminalSessions.js';
import type { AgentState } from './types.js';
import {
  PRIVILEGED_BROADCAST_TYPES,
  recordUsageReport,
  usageLimitsMessage,
} from './usageLimits.js';
import {
  CLAUDE_PRO_MODEL,
  type CoderAi,
  coderOf,
  codersInFolder,
  forgetCoder,
  hireCoder,
  officeHome,
  rememberCoder,
} from './aiOffice/coders.js';
import { registerAiOfficeRoutes } from './aiOffice/routes.js';
import { clearProjectMembers } from './aiOffice/projectMembers.js';
import { ensureRoom, removeRoom, type RoomChange } from './aiOffice/projectRooms.js';
import { listDirectories, removeUserDirectory, saveUserDirectory } from './directories.js';
import { isTerminalCli, launchCliAgent } from './terminal/cliAgentLauncher.js';
import { launchStandaloneAgent } from './terminal/standaloneAgentLauncher.js';
import {
  loadWhiteboard,
  parseWhiteboardTasks,
  saveWhiteboard,
  sendTaskToAgent,
  whiteboardAgents,
} from './whiteboard.js';
import {
  bearerTokenValid,
  isAllowedWebSocketOrigin,
  privilegedHostnames,
  redactTokenQuery,
  standaloneHandshakeVerdict,
} from './wsAuth.js';

/** Options for creating the HTTP + WebSocket server. */
export interface HttpServerOptions {
  /** true = VS Code embedded mode (ephemeral port, no static, quiet logging) */
  embedded: boolean;
  /** Host to bind to. Default: '127.0.0.1' */
  host?: string;
  /** Port to listen on. Default: 0 (auto-assign) */
  port?: number;
  /** Bearer auth token for hook and WebSocket endpoints */
  token: string;
  /** AgentStateStore for WebSocket broadcast piping */
  store: AgentStateStore;
  /** Shared agent lifecycle core (for toggle side effects + standalone restore). Optional in embedded mode. */
  runtime?: AgentRuntime;
  /** Path to SPA dist directory for static serving (standalone only) */
  staticDir?: string;
  /** Cached assets loaded at startup (standalone only) */
  assetCache?: AssetCache;
  /** Callback when a hook event is received */
  onHookEvent?: (providerId: string, event: Record<string, unknown>) => void;
  /** Invoked when setHooksEnabled is toggled via WebSocket. Standalone installs/uninstalls hooks here. */
  onSetHooksEnabled?: SetHooksEnabledSideEffect;
  /** Invoked when an external asset directory is added/removed. Standalone reloads + re-broadcasts assets here. */
  onReloadAssets?: ReloadAssetsSideEffect;
  /** PTY terminals for standalone-launched agents. Absent = terminal feature off
   *  (VS Code embedded mode, where the editor owns terminals). */
  ptyManager?: TerminalSessions;
  /** The package root holding dist/hooks/ (standalone), from which the Usage
   *  Bars toggle installs the status line bridge script. */
  packageRoot?: string;
  /** Extra Host names (beyond loopback and a specific bind address) a
   *  privileged standalone handshake may arrive under -- e.g. a reverse proxy's
   *  public name. See wsAuth.privilegedHostnames. */
  allowedHosts?: readonly string[];
}

/** Result of createHttpServer(). */
export interface HttpServerHandle {
  app: FastifyInstance;
  port: number;
}

const startTime = Date.now();

/**
 * Create a Fastify server with hook endpoint, health check, and WebSocket support.
 *
 * All Fastify-specific code lives in this file. The rest of the server layer is
 * framework-agnostic. If Fastify is ever replaced, only this file changes.
 */
export async function createHttpServer(options: HttpServerOptions): Promise<HttpServerHandle> {
  const app = Fastify({
    // Standalone logs every request. The privilege token rides `/ws?token=`
    // and `/terminal/:id?token=` handshakes, so the url is redacted before it
    // is written -- otherwise every (re)connect would put the secret in stdout
    // and any log file (see wsAuth.redactTokenQuery).
    logger: options.embedded ? false : { serializers: { req: serializeRequestForLog } },
    bodyLimit: MAX_HOOK_BODY_SIZE,
  });

  await app.register(fastifyCors, { origin: true });
  await app.register(fastifyWebsocket);

  // Static SPA serving (standalone mode only)
  if (!options.embedded && options.staticDir) {
    await app.register(fastifyStatic, {
      root: options.staticDir,
      prefix: '/',
    });
    // HTML5 history fallback: serve index.html for unmatched routes
    app.setNotFoundHandler((_req, reply) => {
      reply.sendFile('index.html');
    });
  }

  // ── Routes ──────────────────────────────────────────────────

  const host = options.host ?? '127.0.0.1';
  const allowedHostnames = privilegedHostnames(host, options.allowedHosts ?? []);

  registerHealthRoute(app);
  registerHookRoute(app, options);
  registerUsageRoute(app, options);
  registerWebSocketRoute(app, options, allowedHostnames);
  if (!options.embedded) registerWhiteboardRoutes(app, options, allowedHostnames);
  registerTerminalRoutes(app, {
    token: options.token,
    allowedHostnames,
    ptyManager: options.ptyManager,
  });

  // ── Listen ──────────────────────────────────────────────────

  await app.listen({ host, port: options.port ?? 0 });
  const address = app.server.address();
  const port = typeof address === 'object' ? (address?.port ?? 0) : 0;

  return { app, port };
}

// ── Health ──────────────────────────────────────────────────────

function registerHealthRoute(app: FastifyInstance): void {
  app.get('/api/health', async () => ({
    status: 'ok',
    uptime: Math.floor((Date.now() - startTime) / 1000),
    pid: process.pid,
  }));
}

// ── Hook Events ────────────────────────────────────────────────

function registerHookRoute(app: FastifyInstance, options: HttpServerOptions): void {
  app.post<{
    Params: { providerId: string };
    Body: Record<string, unknown>;
  }>(
    `${HOOK_API_PREFIX}/:providerId`,
    {
      preHandler: bearerAuth(options.token),
      schema: {
        params: {
          type: 'object',
          properties: {
            providerId: { type: 'string', pattern: '^[a-z0-9-]+$' },
          },
          required: ['providerId'],
        },
      },
    },
    async (request, reply) => {
      const { providerId } = request.params;
      const event = request.body;

      if (event.session_id && event.hook_event_name) {
        options.onHookEvent?.(providerId, event);
      }

      reply.send('ok');
    },
  );
}

// ── Whiteboard (AI Office) ─────────────────────────────────────

/**
 * The whiteboard page's API (standalone only). Every call must carry the same
 * `?token=` the office URL carries, under an allowed Host — the board can type
 * into agents' terminals, so it is exactly as privileged as the office itself.
 *   GET  /api/whiteboard        → { tasks, agents }
 *   PUT  /api/whiteboard        { tasks } → { ok }
 *   POST /api/whiteboard/send   { agentId, text } → { sent }
 */
function registerWhiteboardRoutes(
  app: FastifyInstance,
  options: HttpServerOptions,
  allowedHostnames: ReadonlySet<string>,
): void {
  const privileged = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const verdict = standaloneHandshakeVerdict(
      request.url,
      request.headers.host,
      options.token,
      allowedHostnames,
    );
    if (verdict === 'privileged') return true;
    reply.code(401).send({ error: 'unauthorized' });
    return false;
  };

  app.get('/api/whiteboard', async (request, reply) => {
    if (!privileged(request, reply)) return;
    reply.send({
      tasks: loadWhiteboard(),
      agents: whiteboardAgents(options.store, options.ptyManager),
      // Where staff can be hired into: the user's Directories (the + drawer's).
      directories: listDirectories([]).map((d) => ({ name: d.name, path: d.path })),
      canHire: !!options.runtime && !!options.ptyManager?.isAvailable(),
    });
  });

  app.put<{ Body: unknown }>('/api/whiteboard', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const body = request.body as { tasks?: unknown } | null;
    const tasks = parseWhiteboardTasks(body?.tasks);
    if (!tasks) {
      reply.code(400).send({ error: 'invalid tasks' });
      return;
    }
    try {
      saveWhiteboard(tasks);
    } catch (err) {
      console.error('[Pixel Agents] Whiteboard save failed:', err);
      reply.code(500).send({ error: 'save failed' });
      return;
    }
    reply.send({ ok: true });
  });

  app.post<{ Body: unknown }>('/api/whiteboard/send', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const body = request.body as { agentId?: unknown; text?: unknown } | null;
    const agentId = body?.agentId;
    const text = body?.text;
    if (typeof agentId !== 'number' || !Number.isInteger(agentId) || typeof text !== 'string') {
      reply.code(400).send({ error: 'agentId and text required' });
      return;
    }
    reply.send({ sent: sendTaskToAgent(options.ptyManager, agentId, text) });
  });

  // AI Office HQ: chat staff, group chat, conference room (needs the runtime).
  if (options.runtime) {
    registerAiOfficeRoutes(app, {
      store: options.store,
      runtime: options.runtime,
      ptyManager: options.ptyManager,
      privileged,
      previewAllowed: (token, host) =>
        standaloneHandshakeVerdict(
          `/?token=${encodeURIComponent(token)}`,
          host,
          options.token,
          allowedHostnames,
        ) === 'privileged',
      claudeProvider,
      furniture: () => options.assetCache?.furniture?.catalog ?? [],
      sprites: () => options.assetCache?.furniture?.sprites,
      reloadFurniture: options.onReloadAssets
        ? async () => {
            await options.onReloadAssets!((msg) => options.store.broadcast(msg as never));
          }
        : undefined,
      bypassPermissions: () =>
        options.store.getAdapter()?.getSetting<boolean>('pixel-agents.bypassPermissions', false) === true,
    });
  }

  // Add a project folder (a user Directory) from HQ.
  //   POST /api/office/directory  { path, name? } → { ok, reason? }
  app.post<{ Body: unknown }>('/api/office/directory', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const body = request.body as { path?: unknown; name?: unknown } | null;
    if (typeof body?.path !== 'string') {
      reply.code(400).send({ ok: false, reason: 'path required' });
      return;
    }
    const result = saveUserDirectory({
      path: body.path,
      name: typeof body.name === 'string' ? body.name : '',
    });
    if (!result.ok) {
      reply.send({ ok: false, reason: result.reason });
      return;
    }
    // Offices with the host's own folders shown get them on their next connect;
    // the user's list is what changed here.
    options.store.broadcast({ type: 'directoriesLoaded', directories: listDirectories([]) });
    reply.send({ ok: true });
  });

  // Create a project: a folder under Desktop\AI-Projekt (made if missing),
  // added as a Directory. POST /api/office/project { name } → { ok, path }
  app.post<{ Body: unknown }>('/api/office/project', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const raw = (request.body as { name?: unknown } | null)?.name;
    const name = typeof raw === 'string' ? raw.trim().slice(0, 60) : '';
    const folder = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/[. ]+$/, '').trim();
    if (!folder) {
      reply.code(400).send({ ok: false, reason: 'projektet behöver ett namn' });
      return;
    }
    const desktop = path.join(os.homedir(), 'Desktop');
    const base = path.join(fs.existsSync(desktop) ? desktop : os.homedir(), 'AI-Projekt');
    const dir = path.join(base, folder);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      reply.send({ ok: false, reason: err instanceof Error ? err.message : String(err) });
      return;
    }
    const result = saveUserDirectory({ path: dir, name });
    if (!result.ok) {
      reply.send({ ok: false, reason: result.reason });
      return;
    }
    options.store.broadcast({ type: 'directoriesLoaded', directories: listDirectories([]) });
    // A fresh start under an old name: no tasks or chosen members carried over
    // (the chat and the autopilot go by the folder's birth time).
    try {
      saveWhiteboard(loadWhiteboard().filter((t) => t.project !== dir));
      clearProjectMembers(dir);
    } catch {
      /* best effort */
    }
    // Its own room in the office, where its agents sit.
    broadcastRoom(ensureRoom(dir, name));
    reply.send({ ok: true, path: dir });
  });

  /**
   * Close every coder working in `dir` (the whole process tree on Windows, or
   * its child keeps the folder) and return the office's standing ones — the
   * caller starts those again in the office's own folder (bringHome).
   */
  const releaseCoders = async (dir: string): Promise<Array<{ ai: CoderAi; name?: string }>> => {
    const inFolder = new Set(codersInFolder(dir));
    for (const [id, agent] of options.store) {
      if (agent.projectDir && path.resolve(agent.projectDir).toLowerCase().startsWith(path.resolve(dir).toLowerCase())) {
        inFolder.add(id);
      }
    }
    const standing: Array<{ ai: CoderAi; name?: string }> = [];
    for (const id of inFolder) {
      const saved = coderOf(id);
      if (saved && !saved.temporary) standing.push({ ai: saved.ai, name: options.store.get(id)?.agentName });
      const pid = options.ptyManager?.get(id)?.pid;
      if (pid && process.platform === 'win32') {
        await new Promise<void>((resolve) =>
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()),
        );
      }
      options.ptyManager?.dispose(id);
      options.runtime?.closeAgent(id);
      forgetCoder(id);
    }
    if (inFolder.size) await new Promise((res) => setTimeout(res, 2500));
    return standing;
  };
  const bringHome = (standing: Array<{ ai: CoderAi; name?: string }>) => {
    const { runtime, ptyManager, store } = options;
    if (!runtime || !ptyManager) return;
    const bypass = store.getAdapter()?.getSetting<boolean>('pixel-agents.bypassPermissions', false) === true;
    for (const c of standing) {
      hireCoder({ store, runtime, ptyManager, claudeProvider, bypassPermissions: bypass }, c.ai, officeHome(), c.name);
    }
  };

  /** Every office redraws after a project's room came or went. */
  const broadcastRoom = (change: RoomChange | null) => {
    if (!change) return;
    options.store.broadcast({ type: 'areaMappingsLoaded', mappings: change.mappings });
    options.store.broadcast({ type: 'layoutLoaded', layout: change.layout } as never);
  };

  // Remove a project from the office (the list only: its folder and files stay).
  //   POST /api/office/project/remove { path } → { ok }
  app.post<{ Body: unknown }>('/api/office/project/remove', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const raw = (request.body as { path?: unknown } | null)?.path;
    if (typeof raw !== 'string' || !listDirectories([]).some((d) => d.path === raw)) {
      reply.code(400).send({ ok: false, reason: 'okänt projekt' });
      return;
    }
    const projectName = listDirectories([]).find((d) => d.path === raw)?.name ?? path.basename(raw);
    const result = removeUserDirectory(raw);
    if (!result.ok) {
      reply.send({ ok: false, reason: result.reason });
      return;
    }
    // The project's copies of the coders go with it; the office's standing
    // coders that worked there move to the office's own folder.
    bringHome(await releaseCoders(raw));
    broadcastRoom(removeRoom(raw, projectName));
    options.store.broadcast({ type: 'directoriesLoaded', directories: listDirectories([]) });
    reply.send({ ok: true });
  });

  // Delete a project AND its folder with every file in it. Only folders the
  // office made (under Desktop\AI-Projekt) — never another Directory.
  //   POST /api/office/project/delete { path } → { ok, reason? }
  app.post<{ Body: unknown }>('/api/office/project/delete', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const raw = (request.body as { path?: unknown } | null)?.path;
    const known = typeof raw === 'string' ? listDirectories([]).find((d) => d.path === raw) : undefined;
    if (!known) {
      reply.code(400).send({ ok: false, reason: 'okänt projekt' });
      return;
    }
    const desktop = path.join(os.homedir(), 'Desktop');
    const base = path.resolve(path.join(fs.existsSync(desktop) ? desktop : os.homedir(), 'AI-Projekt'));
    const dir = path.resolve(known.path);
    if (path.dirname(dir).toLowerCase() !== base.toLowerCase()) {
      reply.send({
        ok: false,
        reason: 'Bara projekt som kontoret skapat (i Skrivbordet\\AI-Projekt) kan raderas här. Använd "Ta bort projekt" för att bara ta bort det ur listan.',
      });
      return;
    }
    // The coders working in the folder hold it open (Windows won't delete a
    // process's working directory): close them first; the standing ones come back home.
    const standing = await releaseCoders(dir);
    const bringBack = () => bringHome(standing);
    try {
      // Async: the sync version retries by blocking the whole server (it
      // froze for minutes on a locked folder).
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      bringBack();
      reply.send({
        ok: false,
        reason: `Kunde inte radera mappen (${err instanceof Error ? err.message : String(err)}). Stäng program som har filer öppna där och försök igen.`,
      });
      return;
    }
    removeUserDirectory(known.path);
    options.store.broadcast({ type: 'directoriesLoaded', directories: listDirectories([]) });
    broadcastRoom(removeRoom(known.path, known.name));
    bringBack();
    reply.send({ ok: true });
  });

  // Hire: start an AI in an office terminal, in one of the Directories.
  //   POST /api/office/hire  { ai: 'claude' | 'freebuff' | 'fcc' | 'copilot', directoryPath } → { agentId }
  app.post<{ Body: unknown }>('/api/office/hire', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const body = request.body as { ai?: unknown; directoryPath?: unknown } | null;
    const ai = body?.ai;
    const directoryPath = body?.directoryPath;
    const { runtime, ptyManager, store } = options;
    if (!runtime || !ptyManager) {
      reply.code(503).send({ error: 'terminal unavailable' });
      return;
    }
    // Only a Directory the user added may be launched into: the page never
    // names an arbitrary path to run a CLI in.
    // "_kontor": the office's own folder, outside every project.
    const known =
      directoryPath === '_kontor'
        ? { path: officeHome(), name: '_Kontor' }
        : listDirectories([]).find((d) => d.path === directoryPath);
    if (typeof directoryPath !== 'string' || !known) {
      reply.code(400).send({ error: 'unknown directory' });
      return;
    }
    let agentId: number | null = null;
    if (ai === 'claude') {
      const bypass = store.getAdapter()?.getSetting<boolean>('pixel-agents.bypassPermissions', false);
      agentId = launchStandaloneAgent(
        { store, runtime, ptyManager, provider: claudeProvider },
        { directoryPath: known.path, bypassPermissions: bypass === true, model: CLAUDE_PRO_MODEL },
      );
    } else if (isTerminalCli(ai)) {
      const bypass = store.getAdapter()?.getSetting<boolean>('pixel-agents.bypassPermissions', false);
      agentId = launchCliAgent({ store, runtime, ptyManager }, ai, {
        directoryPath: known.path,
        skipPermissions: bypass === true,
      });
    } else {
      reply.code(400).send({ error: 'unknown ai' });
      return;
    }
    if (agentId === null) {
      reply.code(500).send({ error: 'launch failed' });
      return;
    }
    // Brought back automatically when AI Office starts again.
    rememberCoder(store, agentId, ai, known.path);
    reply.send({ agentId });
  });
}

// ── Usage reports ──────────────────────────────────────────────

/** A provider's usage bridge reports the account's plan limits here. Stored,
 *  and passed on to the office when they moved (recordUsageReport). */
function registerUsageRoute(app: FastifyInstance, options: HttpServerOptions): void {
  app.post<{ Params: { providerId: string }; Body: unknown }>(
    `${USAGE_API_PREFIX}/:providerId`,
    {
      preHandler: bearerAuth(options.token),
      schema: {
        params: {
          type: 'object',
          properties: { providerId: { type: 'string', pattern: '^[a-z0-9-]+$' } },
          required: ['providerId'],
        },
      },
    },
    async (request, reply) => {
      const provider = hookProviderById(request.params.providerId);
      if (provider && recordUsageReport(provider, request.body)) {
        options.store.broadcast({ ...usageLimitsMessage(provider.id) });
      }
      const context = provider?.usageBridge?.normalizeContext(request.body);
      if (context) applyReportedContext(options.store, context);
      reply.send('ok');
    },
  );
}

// ── WebSocket ──────────────────────────────────────────────────

function registerWebSocketRoute(
  app: FastifyInstance,
  options: HttpServerOptions,
  allowedHostnames: ReadonlySet<string>,
): void {
  app.get('/ws', { websocket: true }, (socket, request) => {
    // CONNECTION gate. Embedded (VS Code) requires the Bearer token. Standalone
    // requires a same-origin handshake instead (isAllowedWebSocketOrigin), so a
    // non-browser local client with no Origin can still watch the office. What
    // may be DONE over an accepted connection is a separate question, decided
    // below.
    if (options.embedded) {
      if (!bearerTokenValid(request.headers.authorization, options.token)) {
        socket.close(WS_CLOSE_UNAUTHORIZED, 'unauthorized');
        return;
      }
    } else if (!isAllowedWebSocketOrigin(request.headers.origin, request.headers.host)) {
      socket.close(WS_CLOSE_FORBIDDEN_ORIGIN, 'forbidden origin');
      return;
    }

    // Both modes prove privilege with the SAME out-of-band secret, differently
    // carried: embedded sends the Bearer token it was handed in-process;
    // standalone sends the `?token=` the CLI printed in the local URL and the
    // SPA forwarded on this handshake, and it must arrive under an allowed Host
    // -- the same verdict the terminal socket applies. A network POSITION
    // never grants privilege, because every position is reproducible by a
    // forwarder; the Host allowlist can only take it away.
    let privileged = options.embedded;
    if (!options.embedded) {
      const verdict = standaloneHandshakeVerdict(
        request.url,
        request.headers.host,
        options.token,
        allowedHostnames,
      );
      privileged = verdict === 'privileged';
      if (verdict === 'untrusted-host') {
        // The operator has the right URL but reached us under a name they never
        // listed (typically a reverse proxy). Say how to fix it, or the session
        // silently stays watch-only.
        console.warn(
          `[Pixel Agents] Tokened connection via Host "${request.headers.host ?? ''}" is read-only: restart with --allowed-host <that name> to allow changes from it.`,
        );
      }
    }

    const { store } = options;

    // Pipe store events to WebSocket client
    const onAgentAdded = (id: number, agent: AgentState) => {
      safeSend(socket, agentCreatedMessage(id, agent));
    };

    const onAgentRemoved = (id: number) => {
      safeSend(socket, { type: 'agentClosed', id });
    };

    const onBroadcast = (message: Record<string, unknown>) => {
      // The operator's account usage is not for read-only viewers.
      if (!privileged && PRIVILEGED_BROADCAST_TYPES.has(String(message.type))) return;
      safeSend(socket, message);
    };

    store.on('agentAdded', onAgentAdded);
    store.on('agentRemoved', onAgentRemoved);
    store.on('broadcast', onBroadcast);

    // Handle incoming client messages
    socket.on('message', (data: Buffer | string) => {
      try {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (!options.embedded && msg.type) {
          console.log('[Pixel Agents] WS client message:', msg.type);
        }
        handleClientMessage(msg, (m) => safeSend(socket, m), {
          store,
          runtime: options.runtime,
          cache: options.assetCache ?? null,
          onSetHooksEnabled: options.onSetHooksEnabled,
          onReloadAssets: options.onReloadAssets,
          packageRoot: options.packageRoot,
          privileged,
          ptyManager: options.ptyManager,
        });
      } catch {
        // Malformed JSON, ignore
      }
    });

    socket.on('close', () => {
      store.off('agentAdded', onAgentAdded);
      store.off('agentRemoved', onAgentRemoved);
      store.off('broadcast', onBroadcast);
    });
  });
}

// ── Auth Helper ────────────────────────────────────────────────

function bearerAuth(expectedToken: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!bearerTokenValid(request.headers.authorization, expectedToken)) {
      reply.code(401).send('unauthorized');
    }
  };
}

// ── Logging ────────────────────────────────────────────────────

/** Fastify's default request serializer, minus the token query. Exported so a
 *  test can pin that the secret never reaches the log line. */
export function serializeRequestForLog(request: FastifyRequest): Record<string, unknown> {
  return {
    method: request.method,
    url: redactTokenQuery(request.url),
    hostname: request.hostname,
    remoteAddress: request.ip,
    remotePort: request.socket.remotePort,
  };
}

// ── Utilities ──────────────────────────────────────────────────

function safeSend(
  socket: { send: (data: string) => void; readyState: number },
  message: Record<string, unknown>,
): void {
  // WebSocket.OPEN = 1
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(message));
  }
}
