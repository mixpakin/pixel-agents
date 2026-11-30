/**
 * AI Office HQ API (standalone only), behind the same token check as the
 * whiteboard. The HQ page (webview-ui/public/whiteboard.html) polls GET
 * /api/aioffice and posts the VD's actions.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { AgentRuntime } from '../agentRuntime.js';
import type { AgentStateStore } from '../agentStateStore.js';
import type { TerminalSessions } from '../terminal/terminalSessions.js';
import { whiteboardAgents } from '../whiteboard.js';
import { AiOfficeChat } from './chat.js';
import { chatCompletion, LLM_SERVICES, serviceById } from './llm.js';
import { cleanName, cleanRole, loadStaff, StaffRoster, targetFor } from './staff.js';

type Guard = (request: FastifyRequest, reply: FastifyReply) => boolean;

/** Entries of the chat log sent to the page. */
const LOG_SENT = 150;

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
  },
): void {
  const { store, runtime, ptyManager, privileged } = deps;
  const roster = new StaffRoster(store, runtime);
  roster.seatAll();
  const chat = new AiOfficeChat(roster, runtime, store, ptyManager);

  app.get('/api/aioffice', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const agents = whiteboardAgents(store, ptyManager);
    reply.send({
      staff: loadStaff().map((m) => {
        const agentId = roster.agentIdOf(m.id);
        return {
          ...m,
          hasKey: targetFor(m) !== null,
          agentId: agentId ?? null,
          status: agents.find((a) => a.id === agentId)?.status ?? 'away',
        };
      }),
      agents,
      services: LLM_SERVICES,
      settings: chat.settings,
      log: chat.log.slice(-LOG_SENT),
      busy: chat.busy,
      meeting: chat.meeting,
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
    const apiKey = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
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
      apiKey: typeof b.apiKey === 'string' && b.apiKey.trim() ? b.apiKey.trim() : undefined,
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
    reply.send({ ok: true });
  });
}
