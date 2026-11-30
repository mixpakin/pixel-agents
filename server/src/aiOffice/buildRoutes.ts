/**
 * Freebuff's build chat: HQ's "Bygg kontoret" tab.
 *
 *   GET  /api/aioffice/build            → rooms, catalog, colours, the job, the chat
 *   GET  /api/aioffice/build/state      → { agentId, target } (the office walks Freebuff there)
 *   POST /api/aioffice/build/say        { room, text }    → plain commands, else a chat AI reads it
 *   POST /api/aioffice/build/do         { room, action }  → a button (resize, wall, floor, add, remove)
 *   POST /api/aioffice/build/confirm | cancel | stop | undo
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { FurnitureAsset } from '../../../core/src/assets/manifestUtils.js';
import type { AgentStateStore } from '../agentStateStore.js';
import {
  BuildRunner,
  Catalog,
  colorFrom,
  FLOOR_PATTERNS,
  OfficeBuilder,
  type Plan,
  WALL_PRESETS,
} from './builder.js';
import { coderOf } from './coders.js';

type Guard = (request: FastifyRequest, reply: FastifyReply) => boolean;

export type BuildAction =
  | { do: 'resize'; w: number; h: number }
  | { do: 'wall'; color: string }
  | { do: 'floor'; pattern?: number; color?: string }
  | { do: 'add'; item: string; count?: number }
  | { do: 'remove'; item: string }
  | { do: 'room'; name: string }
  | { do: 'search'; q: string };

const NUMBERS: Record<string, number> = { en: 1, ett: 1, två: 2, tre: 3, fyra: 4, fem: 5, sex: 6, sju: 7, åtta: 8, nio: 9, tio: 10 };
const STOP = new Set(['och', 'en', 'ett', 'till', 'i', 'på', 'med', 'lägg', 'ställ', 'sätt', 'köp', 'hämta', 'vill', 'ha', 'jag', 'mig', 'ge', 'kan', 'du', 'det', 'den', 'rummet', 'kontoret', 'bygg', 'placera', 'några', 'fler', 'mer', 'ny', 'nya', 'nytt', 'ta', 'bort', 'släng', 'riv', 'ut']);

function body(request: FastifyRequest): Record<string, unknown> {
  const b = request.body;
  return typeof b === 'object' && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

/** Plain commands in Swedish, clause by clause; null when none was understood. */
export function parseBuildText(text: string, catalog: Catalog, roomNames: string[]): BuildAction[] | null {
  const out: BuildAction[] = [];
  const lower = text.toLowerCase();
  const room = roomNames
    .filter((n) => n.length >= 3)
    .sort((a, b) => b.length - a.length)
    .find((n) => lower.includes(n.toLowerCase()));
  if (room) out.push({ do: 'room', name: room });
  for (const clause of lower.split(/,|\.|;|\boch\b|\bsen\b|\bsedan\b/)) {
    const c = clause.trim();
    if (!c) continue;
    const size = /(\d{1,2})\s*(?:x|×|\*|gånger|på)\s*(\d{1,2})/.exec(c);
    if (size) {
      out.push({ do: 'resize', w: Number(size[1]), h: Number(size[2]) });
      continue;
    }
    const colorWord = c.split(/\s+/).find((w) => colorFrom(w) !== null && !/^\d+$/.test(w));
    if (/tapet|vägg/.test(c) && colorWord) {
      out.push({ do: 'wall', color: colorWord });
      continue;
    }
    const pattern = /mönster\s*(\d)/.exec(c);
    if (/golv|matta/.test(c) && (colorWord || pattern)) {
      out.push({ do: 'floor', color: colorWord, pattern: pattern ? Number(pattern[1]) : undefined });
      continue;
    }
    if (/sök|leta|hitta|visa/.test(c)) {
      const words = c.split(/\s+/).map((w) => w.replace(/[^\p{L}\d_]/gu, ''));
      const item = words.find((w) => w.length >= 2 && !STOP.has(w) && !/sök|leta|hitta|visa|fram/.test(w));
      if (item) {
        out.push({ do: 'search', q: item });
        continue;
      }
    }
    const removing = /ta bort|släng|riv|bär ut|ta ut/.test(c);
    const adding = /lägg|ställ|sätt|köp|hämta|vill ha|ge mig|placera|bygg|fler|mer|ny|nya|nytt/.test(c);
    if (removing || adding) {
      const words = c.split(/\s+/).map((w) => w.replace(/[^\p{L}\d_]/gu, ''));
      const item = words.find((w) => w.length >= 2 && !STOP.has(w) && catalog.find(w));
      if (item) {
        const numWord = words.find((w) => NUMBERS[w] !== undefined || /^\d{1,2}$/.test(w));
        const count = numWord ? (NUMBERS[numWord] ?? Number(numWord)) : 1;
        out.push(removing ? { do: 'remove', item } : { do: 'add', item, count });
      }
    }
  }
  return out.some((a) => a.do !== 'room') ? out : null;
}

export function registerBuildRoutes(
  app: FastifyInstance,
  deps: {
    store: AgentStateStore;
    privileged: Guard;
    furniture: () => FurnitureAsset[];
    /** A chat AI reads what the plain parser didn't understand. */
    ask: (system: string, user: string) => Promise<{ text?: string; error?: string; who?: string }>;
  },
): void {
  const { store, privileged } = deps;
  let catalogCache: { from: FurnitureAsset[]; catalog: Catalog } | null = null;
  const catalog = () => {
    const assets = deps.furniture();
    if (!catalogCache || catalogCache.from !== assets) catalogCache = { from: assets, catalog: new Catalog(assets) };
    return catalogCache.catalog;
  };
  const builder = new OfficeBuilder(catalog);
  const runner = new BuildRunner((layout) => {
    store.broadcast({ type: 'layoutLoaded', layout } as never);
  });
  runner.say('Freebuff', 'Hej chefen! Jag är kontorets byggare. Säg vad du vill ändra – t.ex. "gör kontoret 20x12", "blå tapet", "lägg till två växter" – eller välj i katalogen nedanför.');
  let pending: { actions: BuildAction[]; room: string; text: string } | null = null;
  let thinking = false;
  /** The last search Freebuff answered: the page filters its catalog by it. */
  let lastSearch = '';
  const searchOffers = (q: string) => {
    const w = q.toLowerCase();
    // "datorn", "växterna": the word without its Swedish ending too.
    const stems = [w, w.replace(/(arna|erna|orna|na|en|et|n|r)$/, '')].filter((x) => x.length >= 2);
    const best = catalog().find(w);
    return catalog().offers.filter(
      (o) =>
        o === best ||
        stems.some((x) => o.label.toLowerCase().includes(x) || o.id.toLowerCase().includes(x) || o.category.toLowerCase() === x),
    );
  };

  /** Freebuff's character: the office's standing Freebuff (not a project copy). */
  const builderAgent = (): { id: number; name: string } | null => {
    let best: { id: number; name: string } | null = null;
    for (const [id, agent] of store) {
      const c = coderOf(id);
      const isFreebuff = c ? c.ai === 'freebuff' : agent.providerId === 'freebuff';
      if (!isFreebuff || agent.leadAgentId !== undefined) continue;
      const name = agent.agentName ?? 'Freebuff';
      if (!c?.temporary) return { id, name };
      best ??= { id, name };
    }
    return best;
  };

  /** One action as a plan maker, in a room (a "room" action changes the room for the rest). */
  const makers = (actions: BuildAction[], startRoom: string): { room: string; makers: Array<() => Plan | { error: string }> } => {
    let room = startRoom;
    const list: Array<() => Plan | { error: string }> = [];
    for (const a of actions) {
      const r = room;
      switch (a.do) {
        case 'room': {
          const found = builder.room(a.name);
          if (found) room = found.id;
          break;
        }
        case 'resize':
          list.push(() => builder.resize(r, a.w, a.h));
          break;
        case 'wall': {
          const color = colorFrom(a.color);
          const name = WALL_PRESETS.find((p) => JSON.stringify(p.color) === JSON.stringify(color))?.name ?? a.color;
          list.push(() => (color ? builder.paintWalls(r, color, name) : { error: `jag känner inte igen färgen ${a.color}` }));
          break;
        }
        case 'floor': {
          const color = a.color ? colorFrom(a.color) : null;
          const pattern = a.pattern && FLOOR_PATTERNS.includes(a.pattern) ? a.pattern : null;
          const what = [pattern ? `mönster ${pattern}` : '', color ? (WALL_PRESETS.find((p) => JSON.stringify(p.color) === JSON.stringify(color))?.name ?? a.color ?? '') : ''].filter(Boolean).join(', ') || 'nytt';
          list.push(() => (pattern || color ? builder.paintFloor(r, pattern, color, what) : { error: 'säg en färg eller ett mönster för golvet' }));
          break;
        }
        case 'add': {
          const offer = catalog().find(a.item);
          list.push(() => (offer ? builder.add(r, offer.id, a.count ?? 1) : { error: `jag hittar ingen ${a.item} i katalogen` }));
          break;
        }
        case 'remove':
          list.push(() => builder.remove(r, a.item));
          break;
        case 'search':
          break;
      }
    }
    return { room, makers: list };
  };

  /** Build the actions now, or ask first when one takes something away. */
  const run = (actions: BuildAction[], room: string, text: string): string => {
    const { room: endRoom, makers: list } = makers(actions, room);
    for (const a of actions) {
      if (a.do !== 'search') continue;
      const hits = searchOffers(a.q);
      runner.say(
        'Freebuff',
        hits.length
          ? `Jag hittade ${hits.length} ${hits.length === 1 ? 'sak' : 'saker'} för "${a.q}" – de syns i katalogen nedanför. Klicka på en bild så hämtar jag den!`
          : `Jag hittar inget som heter "${a.q}" i katalogen. Bläddra gärna själv nedanför.`,
      );
      lastSearch = a.q;
    }
    // Check the first plan now: a shrink or a big removal asks first.
    for (const m of list) {
      const p = m();
      if ('error' in p) continue;
      if (p.confirm) {
        pending = { actions, room, text };
        runner.say('Freebuff', p.confirm);
        return endRoom;
      }
      break;
    }
    for (const m of list) runner.start(m);
    if (!list.length && !actions.some((a) => a.do === 'search')) runner.say('Freebuff', 'Okej, jag jobbar i det rummet nu.');
    return endRoom;
  };

  const interpret = async (text: string, roomId: string): Promise<{ actions: BuildAction[]; reply: string } | { error: string }> => {
    const rooms = builder.rooms();
    const room = rooms.find((r) => r.id === roomId) ?? rooms[0];
    const inner = room ? OfficeBuilder.inner(room) : null;
    const system = [
      'Du är Freebuff, AI-kontorets glada byggare. VD:n ber dig ändra kontoret (ett pixelkontor med rum).',
      'Svara ENDAST med JSON: {"svar":"kort svar på svenska som Freebuff","actions":[...]}',
      'Möjliga actions:',
      '{"do":"resize","w":bredd,"h":höjd}  (rummets golv i rutor, 3-60)',
      '{"do":"wall","color":"färgnamn eller #hex"}  (tapet/väggfärg)',
      '{"do":"floor","pattern":1-9,"color":"färgnamn eller #hex"}  (golv; båda valfria)',
      '{"do":"add","item":"ID","count":antal}',
      '{"do":"remove","item":"ID eller namn"}',
      '{"do":"room","name":"rumsnamn"}  (byt rum för actions efter)',
      '{"do":"search","q":"sökord"}  (visa saker i katalogen så VD:n får välja bild)',
      `Färgnamn: ${WALL_PRESETS.map((p) => p.name).join(', ')} (eller #hex).`,
      `Möbler (ID = namn): ${catalog().offers.map((o) => `${o.id} = ${o.label}`).join('; ')}`,
      `Rum: ${rooms.map((r) => { const i = OfficeBuilder.inner(r); return `${r.name} (${i.w}×${i.h})`; }).join(', ')}`,
      room && inner ? `VD:n tittar på ${room.name}, ${inner.w}×${inner.h} rutor, med: ${builder.contents(room.id).join(', ') || 'inget'}.` : '',
      'Är det bara prat eller en fråga: tom actions-lista och ett kort svar. Gör inte mer än VD:n bad om.',
    ].join('\n');
    const res = await deps.ask(system, text);
    if (!res.text) return { error: res.error ?? 'ingen chatt-AI svarade' };
    const m = /\{[\s\S]*\}/.exec(res.text);
    if (!m) return { actions: [], reply: res.text.trim().slice(0, 500) };
    try {
      const raw = JSON.parse(m[0]) as { svar?: unknown; actions?: unknown };
      const actions = Array.isArray(raw.actions)
        ? (raw.actions.filter((a) => a && typeof a === 'object' && typeof (a as { do?: unknown }).do === 'string') as BuildAction[])
        : [];
      return { actions, reply: typeof raw.svar === 'string' ? raw.svar : '' };
    } catch {
      return { actions: [], reply: res.text.trim().slice(0, 500) };
    }
  };

  app.get('/api/aioffice/build', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const who = builderAgent();
    reply.send({
      rooms: builder.rooms().map((r) => ({ id: r.id, name: r.name, ...OfficeBuilder.inner(r) })),
      offers: catalog().offers,
      walls: WALL_PRESETS.map((p) => ({ name: p.name, hex: p.hex })),
      floors: FLOOR_PATTERNS,
      job: runner.view(),
      queued: runner.queued,
      pending: pending ? { text: pending.text } : null,
      log: runner.log,
      canUndo: runner.canUndo,
      builder: who,
      thinking,
      search: lastSearch,
      searchHits: lastSearch ? searchOffers(lastSearch).map((o) => o.id) : [],
    });
  });

  app.get('/api/aioffice/build/state', async (request, reply) => {
    if (!privileged(request, reply)) return;
    reply.send({ agentId: builderAgent()?.id ?? null, target: runner.target });
  });

  app.post('/api/aioffice/build/say', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '';
    let room = typeof b.room === 'string' ? b.room : 'kontoret';
    if (!text) return reply.code(400).send({ error: 'tomt meddelande' });
    runner.say('VD', text);
    if (pending && /^(ja|japp|jajamen|kör|ok|okej|gör det|bygg|yes)\b/i.test(text)) {
      const p = pending;
      pending = null;
      const { makers: list } = makers(p.actions, p.room);
      for (const m of list) runner.start(m);
      return reply.send({ ok: true, room: p.room });
    }
    if (pending && /^(nej|avbryt|stopp|glöm)/i.test(text)) {
      pending = null;
      runner.say('Freebuff', 'Okej, jag låter bli.');
      return reply.send({ ok: true, room });
    }
    pending = null;
    lastSearch = '';
    const names = builder.rooms().map((r) => r.name);
    const parsed = parseBuildText(text, catalog(), names);
    if (parsed) {
      room = run(parsed, room, text);
      return reply.send({ ok: true, room });
    }
    if (thinking) {
      runner.say('Freebuff', 'Vänta lite, jag funderar fortfarande på förra grejen!');
      return reply.send({ ok: true, room });
    }
    thinking = true;
    try {
      const res = await interpret(text, room);
      if ('error' in res) {
        runner.say('Freebuff', `Jag förstod inte riktigt (${res.error}). Prova t.ex. "gör rummet 12x10", "grön tapet" eller välj i katalogen.`);
      } else {
        if (res.reply) runner.say('Freebuff', res.reply);
        if (res.actions.length) room = run(res.actions, room, text);
      }
    } finally {
      thinking = false;
    }
    reply.send({ ok: true, room });
  });

  app.post('/api/aioffice/build/do', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const room = typeof b.room === 'string' ? b.room : 'kontoret';
    const a = b.action as BuildAction | undefined;
    if (!a || typeof a !== 'object' || typeof a.do !== 'string') return reply.code(400).send({ error: 'okänd åtgärd' });
    pending = null;
    const describe: Record<string, string> = {
      resize: a.do === 'resize' ? `Gör rummet ${a.w} × ${a.h}` : '',
      wall: a.do === 'wall' ? `Tapet: ${a.color}` : '',
      floor: a.do === 'floor' ? `Golv: ${[a.pattern ? `mönster ${a.pattern}` : '', a.color ?? ''].filter(Boolean).join(', ')}` : '',
      add: a.do === 'add' ? `Ställ in: ${catalog().offers.find((o) => o.id === a.item)?.label ?? a.item}${(a.count ?? 1) > 1 ? ` × ${a.count}` : ''}` : '',
      remove: a.do === 'remove' ? `Ta bort: ${a.item}` : '',
    };
    runner.say('VD', describe[a.do] || a.do);
    reply.send({ ok: true, room: run([a], room, describe[a.do] || a.do) });
  });

  app.post('/api/aioffice/build/confirm', async (request, reply) => {
    if (!privileged(request, reply)) return;
    if (!pending) return reply.send({ ok: false });
    const p = pending;
    pending = null;
    runner.say('VD', 'Ja, bygg.');
    for (const m of makers(p.actions, p.room).makers) runner.start(m);
    reply.send({ ok: true });
  });

  app.post('/api/aioffice/build/cancel', async (request, reply) => {
    if (!privileged(request, reply)) return;
    if (pending) runner.say('Freebuff', 'Okej, jag låter bli.');
    pending = null;
    reply.send({ ok: true });
  });

  app.post('/api/aioffice/build/stop', async (request, reply) => {
    if (!privileged(request, reply)) return;
    pending = null;
    runner.stop();
    reply.send({ ok: true });
  });

  app.post('/api/aioffice/build/undo', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const title = runner.undoLast();
    runner.say('Freebuff', title ? `Ångrat: ${title}. Allt är som innan.` : 'Det finns inget att ångra.');
    reply.send({ ok: !!title });
  });
}
