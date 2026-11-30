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
  CATEGORY_NAMES,
  type Color,
  colorFrom,
  CUSTOM_PREFIX,
  FLOOR_PATTERNS,
  OfficeBuilder,
  type Plan,
  type Rect,
  WALL_PRESETS,
  type Where,
} from './builder.js';
import {
  type Base,
  customImage,
  deleteCustom,
  DRAW_PROMPT,
  saveDrawing,
  saveVariant,
  variantPixels,
  variantPrompt,
} from './creator.js';
import { writeLayoutToFile } from '../layoutPersistence.js';
import { coderOf } from './coders.js';
import { readLayout } from './projectRooms.js';

type Guard = (request: FastifyRequest, reply: FastifyReply) => boolean;

export type BuildAction =
  | { do: 'resize'; w: number; h: number }
  | { do: 'wall'; color: string }
  | { do: 'floor'; pattern?: number; color?: string }
  | { do: 'add'; item: string; count?: number; color?: string }
  | { do: 'remove'; item: string }
  | { do: 'room'; name: string }
  | { do: 'search'; q: string }
  | { do: 'create'; desc: string; count?: number; base?: string; replace?: string }
  | { do: 'recolor'; uid: string; color?: string }
  | { do: 'move'; uid: string; col: number; row: number }
  | { do: 'rotate'; uid: string }
  | { do: 'delete'; uid: string }
  | { do: 'replace'; uid: string; item: string }
  | { do: 'buildroom'; wall?: string; floor?: string }
  | { do: 'clear' };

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
  // "Skapa / rita en ny …": Freebuff has it drawn (several designs for "flera", "tre olika" …).
  if (/\b(skapa|rita|designa|uppfinn|tillverka|hitta på|gör en egen|gör egna)\b|modell|varianter|olika sorter/.test(lower)) {
    const n = /\b(\d{1,2})\b/.exec(lower)?.[1];
    const word = Object.keys(NUMBERS).find((w) => NUMBERS[w] > 1 && ` ${lower} `.replace(/[^\p{L}\d]+/gu, ' ').includes(` ${w} `));
    const count = n ? Number(n) : word ? NUMBERS[word] : /flera|olika|några|modeller|varianter/.test(lower) ? 3 : 1;
    return [{ do: 'create', desc: text, count: Math.max(1, Math.min(4, count)) }];
  }
  const room = roomNames
    .filter((n) => n.length >= 3)
    .sort((a, b) => b.length - a.length)
    .find((n) => lower.includes(n.toLowerCase()));
  if (room) out.push({ do: 'room', name: room });
  for (const clause of lower.split(/,|\.|;|\boch\b|\bsen\b|\bsedan\b/)) {
    const c = clause.trim();
    if (!c) continue;
    if (/bygg (ett |nytt )?rum|gör (ett |det )?(till )?(ett )?rum|rum här/.test(c)) {
      out.push({ do: 'buildroom' });
      continue;
    }
    if (/\b(riv|töm|rensa)\b/.test(c)) {
      out.push({ do: 'clear' });
      continue;
    }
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
      if (item && !(removing && /vägg|tavl/.test(c))) {
        const numWord = words.find((w) => NUMBERS[w] !== undefined || /^\d{1,2}$/.test(w));
        const count = numWord ? (NUMBERS[numWord] ?? Number(numWord)) : 1;
        out.push(removing ? { do: 'remove', item } : { do: 'add', item, count, color: colorWord });
      } else if (removing) {
        // "ta bort väggmöblerna", "ta bort allt": the builder knows these groups.
        const rest = words.filter((w) => w && !STOP.has(w) && !/^(ta|bort|släng|riv|bär|ut)$/.test(w)).join(' ');
        out.push({ do: 'remove', item: /vägg|tavl/.test(c) ? 'vägg' : rest || 'allt' });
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
    /** Reload the furniture (after Freebuff made something) and send it to every office. */
    reloadFurniture?: () => Promise<void>;
    /** The furniture's pixels (hex per pixel), for variants of the office's own art. */
    sprites?: () => Map<string, string[][]> | undefined;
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
  let pending: { actions: BuildAction[]; room: Where; text: string } | null = null;
  let thinking = false;
  /**
   * Picking in the office itself: while HQ's build tab is open it says which tool is
   * up (a heartbeat), and the office turns clicks into an area, a thing, or where
   * the chosen thing goes. Both sides read the pick from here.
   */
  const ui = { tool: '', moving: false, until: 0 };
  const pick: { area: Rect | null; uid: string | null; seq: number } = { area: null, uid: null, seq: 0 };
  const pickMode = (): 'area' | 'thing' | 'move' | null => {
    if (Date.now() > ui.until || !ui.tool) return null;
    if (ui.tool === 'change') return ui.moving ? 'move' : 'thing';
    return ui.tool === 'create' ? null : 'area';
  };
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
  const makers = (actions: BuildAction[], startRoom: Where): { room: Where; makers: Array<() => Plan | { error: string }> } => {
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
          const offer = catalog().offers.find((o) => o.id === a.item) ?? catalog().find(a.item);
          const c = a.color ? colorFrom(a.color) : null;
          // Furniture keeps its shading: tinted (colorize), a little less bright than a wall.
          const tint: Color | null = c ? { ...c, b: Math.round(c.b / 2), colorize: true } : null;
          const name = c ? (WALL_PRESETS.find((p) => JSON.stringify(p.color) === JSON.stringify(c))?.name ?? a.color) : undefined;
          list.push(() => (offer ? builder.add(r, offer.id, a.count ?? 1, tint, name) : { error: `jag hittar ingen ${a.item} i katalogen` }));
          break;
        }
        case 'buildroom': {
          const w = a.wall ? colorFrom(a.wall) : null;
          const f = a.floor ? colorFrom(a.floor) : null;
          list.push(() => builder.buildRoomAt(r, w, null, f));
          break;
        }
        case 'clear':
          list.push(() => builder.clearArea(r));
          break;
        case 'create':
          break;
        case 'recolor': {
          const c = a.color ? colorFrom(a.color) : null;
          const tint: Color | null = c ? { ...c, b: Math.round(c.b / 2), colorize: true } : null;
          list.push(() => builder.recolor(a.uid, tint, a.color ?? 'original'));
          break;
        }
        case 'move':
          list.push(() => builder.moveItem(a.uid, a.col, a.row));
          break;
        case 'rotate':
          list.push(() => builder.rotateItem(a.uid));
          break;
        case 'delete':
          list.push(() => builder.deleteItem(a.uid));
          break;
        case 'replace':
          list.push(() => builder.replaceItem(a.uid, a.item));
          break;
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
  const run = (actions: BuildAction[], room: Where, text: string): Where => {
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
    if (!list.length && actions.some((a) => a.do === 'room') && !actions.some((a) => a.do === 'search' || a.do === 'create')) runner.say('Freebuff', 'Okej, jag jobbar i det rummet nu.');
    return endRoom;
  };

  /** The office's own piece a new thing is made from: named, else the best word match, else the AI picks. */
  const baseFor = async (desc: string, named?: string): Promise<Base | null> => {
    const sprites = deps.sprites?.();
    const make = (type: string): Base | null => {
      let id = type.split(':')[0];
      if (id === 'WORKSTATION') id = 'PC_FRONT_OFF';
      const a = catalog().raw(id);
      const sprite = sprites?.get(id);
      if (!a || !sprite?.length) return null;
      return {
        id,
        name: catalog().label(id),
        category: a.category,
        sprite,
        footprintW: a.footprintW,
        footprintH: a.footprintH,
        wall: !!a.canPlaceOnWalls,
        surface: !!a.canPlaceOnSurfaces,
        backgroundTiles: a.backgroundTiles ?? 0,
      };
    };
    if (named) return make(named);
    for (const w of desc.toLowerCase().split(/[^\p{L}\d_-]+/u)) {
      if (w.length < 3 || STOP.has(w)) continue;
      const o = catalog().find(w);
      if (o) {
        const b = make(o.id);
        if (b) return b;
      }
    }
    const offers = catalog().offers.filter((o) => !o.custom && o.id !== 'WORKSTATION');
    const res = await deps.ask(
      'Svara ENDAST med ett ID ur listan: den sak i kontoret som bäst kan göras om till det VD:n beskriver (rätt storlek och typ).',
      `VD:n vill ha: ${desc}\nID: ${offers.map((o) => `${o.id} (${o.label})`).join(', ')}`,
    );
    const hit = offers.find((o) => res.text && new RegExp(`\\b${o.id}\\b`).test(res.text));
    return hit ? make(hit.id) : null;
  };

  /** Make what the catalog lacks: a version of the office's own art (several designs for "flera"). */
  const create = async (desc: string, count: number, where: Where, named?: string, replaceUid?: string): Promise<void> => {
    runner.say('Freebuff', count > 1 ? `Kul! Jag tar fram ${count} olika förslag – det tar en liten stund…` : 'Kul! Jag tar fram den – det tar en liten stund…');
    const base = await baseFor(desc, named);
    if (base) runner.say('Freebuff', `Jag utgår från kontorets ${base.name.toLowerCase()} så att den passar in.`);
    const made: string[] = [];
    for (let n = 0; n < count; n++) {
      const ask = count > 1 ? `${desc}\n(Förslag ${n + 1} av ${count}: gör den tydligt annorlunda än de andra förslagen – andra färger och detaljer.)` : desc;
      const res = await deps.ask(base ? variantPrompt(base) : DRAW_PROMPT, ask);
      if (!res.text) {
        runner.say('Freebuff', `Det gick inte: ${res.error ?? 'ingen chatt-AI svarade'}.`);
        break;
      }
      let drawn: { id: string; name: string } | { error: string };
      if (base) {
        const px = variantPixels(res.text, base);
        drawn = 'error' in px ? px : saveVariant(px.name, px.sprite, base);
      } else {
        drawn = saveDrawing(res.text);
      }
      if ('error' in drawn) {
        runner.say('Freebuff', `Förslag ${n + 1} misslyckades: ${drawn.error}.`);
        continue;
      }
      made.push(drawn.id);
      runner.say('Freebuff', `Klar: ${drawn.name}${res.who ? ` (formgiven av ${res.who})` : ''}. Den finns under "Egna saker".`);
    }
    if (!made.length) return;
    try {
      await deps.reloadFurniture?.();
    } catch (err) {
      runner.say('Freebuff', `Jag kunde inte ladda in den nya saken: ${err instanceof Error ? err.message : String(err)}.`);
      return;
    }
    if (replaceUid) {
      // A version of a thing in the office: the first design takes its place.
      run([{ do: 'replace', uid: replaceUid, item: made[0] }], where, desc);
      if (made.length > 1) runner.say('Freebuff', 'De andra förslagen ligger under "Egna saker" – klicka på en för att byta.');
      return;
    }
    run(made.map((id) => ({ do: 'add' as const, item: id, count: 1 })), where, desc);
  };

  /** Search, create (async) and build: everything a message or a button asked for. */
  const perform = async (actions: BuildAction[], where: Where, text: string): Promise<Where> => {
    const end = run(actions.filter((a) => a.do !== 'create'), where, text);
    for (const a of actions) {
      if (a.do !== 'create') continue;
      thinking = true;
      try {
        await create(a.desc, Math.max(1, Math.min(4, a.count ?? 1)), end, a.base, a.replace);
      } finally {
        thinking = false;
      }
    }
    return end;
  };

  const interpret = async (text: string, where: Where): Promise<{ actions: BuildAction[]; reply: string } | { error: string }> => {
    const rooms = builder.rooms();
    const room = builder.room(where) ?? rooms[0];
    const inner = room && !room.marked ? OfficeBuilder.inner(room) : null;
    const system = [
      'Du är Freebuff, AI-kontorets glada byggare. VD:n ber dig ändra kontoret (ett pixelkontor med rum).',
      'Svara ENDAST med JSON: {"svar":"kort svar på svenska som Freebuff","actions":[...]}',
      'Möjliga actions:',
      '{"do":"resize","w":bredd,"h":höjd}  (rummets golv i rutor, 3-60; inte för markerat område)',
      '{"do":"wall","color":"färgnamn eller #hex"}  (tapet/väggfärg)',
      '{"do":"floor","pattern":1-9,"color":"färgnamn eller #hex"}  (golv; båda valfria)',
      '{"do":"add","item":"ID","count":antal,"color":"färg (valfri)"}',
      '{"do":"remove","item":"ID eller namn"}',
      '{"do":"room","name":"rumsnamn"}  (byt rum för actions efter)',
      '{"do":"search","q":"sökord"}  (visa saker i katalogen så VD:n får välja bild)',
      '{"do":"create","desc":"beskrivning av en ny sak","count":1-4}  (när katalogen saknar det VD:n vill ha – den ritas som pixelkonst)',
      '{"do":"buildroom","wall":"färg","floor":"färg"}  (bygg ett rum i det markerade området)',
      '{"do":"clear"}  (riv allt i det markerade området)',
      `Färgnamn: ${WALL_PRESETS.map((p) => p.name).join(', ')} (eller #hex).`,
      `Möbler (ID = namn): ${catalog().offers.map((o) => `${o.id} = ${o.label}`).join('; ')}`,
      `Rum: ${rooms.map((r) => { const i = OfficeBuilder.inner(r); return `${r.name} (${i.w}×${i.h})`; }).join(', ')}`,
      room?.marked
        ? `VD:n har markerat ett område på kartan: ${room.rect.w} × ${room.rect.h} rutor. Ändringar gäller där.`
        : room && inner
          ? `VD:n tittar på ${room.name}, ${inner.w}×${inner.h} rutor, med: ${builder.contents(room.id).join(', ') || 'inget'}.`
          : '',
      'Är det bara prat eller en fråga: tom actions-lista och ett kort svar. Gör inte mer än VD:n bad om.',
      'Är du OSÄKER på vad VD:n menar (vilket rum, vilken sak, vilken färg, hur många): gissa inte – ställ EN kort fråga i "svar" (gärna med 2-3 alternativ) och lämna actions tom.',
      'Ta bort: item "vägg" = allt på väggarna (tavlor, klockor), "allt" = allt i området.',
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

  /** Where a request goes: the marked area when there is one, else the room. */
  const whereOf = (b: Record<string, unknown>): { room: string; where: Where } => {
    const room = typeof b.room === 'string' ? b.room : 'kontoret';
    const a = b.area as Partial<Rect> | null | undefined;
    const ok = a && typeof a === 'object' && [a.col, a.row, a.w, a.h].every((n) => typeof n === 'number' && Number.isFinite(n));
    return { room, where: ok ? (a as Rect) : room };
  };
  const roomOut = (w: Where, fallback: string) => (typeof w === 'string' ? w : fallback);

  app.get('/api/aioffice/build', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const who = builderAgent();
    reply.send({
      rooms: builder.rooms().map((r) => ({ id: r.id, name: r.name, ...OfficeBuilder.inner(r) })),
      offers: catalog().offers,
      categories: CATEGORY_NAMES,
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
      pick,
      moving: ui.moving,
    });
  });

  // HQ's heartbeat: the tool it shows (and whether "Flytta" waits for a spot).
  app.post('/api/aioffice/build/ui', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    ui.tool = typeof b.tool === 'string' ? b.tool : '';
    if (typeof b.moving === 'boolean') ui.moving = b.moving;
    ui.until = b.open === false ? 0 : Date.now() + 3500;
    reply.send({ ok: true, mode: pickMode() });
  });

  // A pick, from the office (or HQ's own map): an area, a thing, or where the chosen thing goes.
  app.post('/api/aioffice/build/pick', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const a = b.area as Partial<Rect> | null | undefined;
    if (b.move && typeof b.move === 'object' && pick.uid) {
      const m = b.move as { col?: unknown; row?: unknown };
      if (typeof m.col === 'number' && typeof m.row === 'number') {
        runner.say('VD', 'Flytta hit');
        run([{ do: 'move', uid: pick.uid, col: m.col, row: m.row }], 'kontoret', 'Flytta');
        ui.moving = false;
        pick.seq++;
      }
    } else if (typeof b.uid === 'string') {
      pick.uid = b.uid;
      pick.area = null;
      pick.seq++;
    } else if (a === null || (a && [a.col, a.row, a.w, a.h].every((n) => typeof n === 'number' && Number.isFinite(n)))) {
      pick.area = a ? (a as Rect) : null;
      if (a) pick.uid = null;
      if (b.clearThing) pick.uid = null;
      pick.seq++;
    }
    reply.send({ ok: true, seq: pick.seq });
  });

  // The map the VD marks areas on: tile colours, things, where Freebuff works.
  app.get('/api/aioffice/build/map', async (request, reply) => {
    if (!privileged(request, reply)) return;
    reply.send({ ...(builder.map() ?? { cols: 0, rows: 0, tiles: [], furniture: [] }), target: runner.target });
  });

  // A picture Freebuff had drawn.
  app.get<{ Params: { id: string } }>('/api/aioffice/build/img/:id', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const png = customImage(request.params.id);
    if (!png) return reply.code(404).send({ error: 'ingen sådan bild' });
    reply.header('Cache-Control', 'max-age=86400').type('image/png').send(png);
  });

  // Throw away one of Freebuff's own things (and take it out of the office).
  app.post('/api/aioffice/build/custom/delete', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const id = String(body(request).id ?? '');
    if (!id.startsWith(CUSTOM_PREFIX)) return reply.code(400).send({ error: 'bara egna saker kan slängas' });
    const label = catalog().label(id);
    const l = readLayout();
    if (l && l.furniture.some((f) => f.type.split(':')[0] === id)) {
      l.furniture = l.furniture.filter((f) => f.type.split(':')[0] !== id);
      writeLayoutToFile(l);
      store.broadcast({ type: 'layoutLoaded', layout: l } as never);
    }
    if (!deleteCustom(id)) return reply.code(404).send({ error: 'hittade inte saken' });
    await deps.reloadFurniture?.();
    runner.say('Freebuff', `Slängt: ${label}.`);
    reply.send({ ok: true });
  });

  app.get('/api/aioffice/build/state', async (request, reply) => {
    if (!privileged(request, reply)) return;
    reply.send({ agentId: builderAgent()?.id ?? null, target: runner.target, pickMode: pickMode(), pick: { area: pick.area, uid: pick.uid } });
  });

  app.post('/api/aioffice/build/say', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '';
    const { room, where } = whereOf(b);
    if (!text) return reply.code(400).send({ error: 'tomt meddelande' });
    runner.say('VD', text);
    if (pending && /^(ja|japp|jajamen|kör|ok|okej|gör det|bygg|yes)\b/i.test(text)) {
      const p = pending;
      pending = null;
      for (const m of makers(p.actions, p.room).makers) runner.start(m);
      return reply.send({ ok: true, room });
    }
    if (pending && /^(nej|avbryt|stopp|glöm)/i.test(text)) {
      pending = null;
      runner.say('Freebuff', 'Okej, jag låter bli.');
      return reply.send({ ok: true, room });
    }
    pending = null;
    lastSearch = '';
    if (thinking) {
      runner.say('Freebuff', 'Vänta lite, jag håller fortfarande på med förra grejen!');
      return reply.send({ ok: true, room });
    }
    const names = builder.rooms().map((r) => r.name);
    const parsed = parseBuildText(text, catalog(), names);
    // Answer at once; drawing takes a while and the page polls the chat.
    if (parsed) {
      const end = run(parsed.filter((a) => a.do !== 'create'), where, text);
      if (parsed.some((a) => a.do === 'create')) void perform(parsed.filter((a) => a.do === 'create'), end, text);
      return reply.send({ ok: true, room: roomOut(end, room) });
    }
    thinking = true;
    void (async () => {
      try {
        const res = await interpret(text, where);
        if ('error' in res) {
          runner.say('Freebuff', `Jag förstod inte riktigt (${res.error}). Prova t.ex. "gör rummet 12x10", "grön tapet", "skapa en gaming-dator" eller välj i katalogen.`);
        } else {
          if (res.reply) runner.say('Freebuff', res.reply);
          thinking = false;
          if (res.actions.length) await perform(res.actions, where, text);
        }
      } finally {
        thinking = false;
      }
    })();
    reply.send({ ok: true, room });
  });

  app.post('/api/aioffice/build/do', async (request, reply) => {
    if (!privileged(request, reply)) return;
    const b = body(request);
    const { room, where } = whereOf(b);
    const a = b.action as BuildAction | undefined;
    if (!a || typeof a !== 'object' || typeof a.do !== 'string') return reply.code(400).send({ error: 'okänd åtgärd' });
    pending = null;
    const label = (id: string) => catalog().offers.find((o) => o.id === id)?.label ?? id;
    const here = typeof where === 'object' ? ' (markerat område)' : '';
    const describe =
      a.do === 'resize' ? `Gör rummet ${a.w} × ${a.h}`
      : a.do === 'wall' ? `Tapet: ${a.color}`
      : a.do === 'floor' ? `Golv: ${[a.pattern ? `mönster ${a.pattern}` : '', a.color ?? ''].filter(Boolean).join(', ')}`
      : a.do === 'add' ? `Ställ in: ${label(a.item)}${(a.count ?? 1) > 1 ? ` × ${a.count}` : ''}${a.color ? `, ${a.color}` : ''}`
      : a.do === 'remove' ? `Ta bort: ${a.item}`
      : a.do === 'buildroom' ? 'Bygg ett rum här'
      : a.do === 'clear' ? 'Riv allt här'
      : a.do === 'create' ? `Skapa: ${a.desc}`
      : a.do === 'recolor' ? `Måla om: ${a.color ?? 'original'}`
      : a.do === 'move' ? 'Flytta'
      : a.do === 'rotate' ? 'Vrid'
      : a.do === 'delete' ? 'Ta bort'
      : a.do === 'replace' ? `Byt mot: ${label(a.item)}`
      : a.do;
    runner.say('VD', describe + here);
    if (a.do === 'create') {
      if (thinking) {
        runner.say('Freebuff', 'Vänta lite, jag håller fortfarande på med förra grejen!');
        return reply.send({ ok: true, room });
      }
      void perform([a], where, describe);
      return reply.send({ ok: true, room });
    }
    reply.send({ ok: true, room: roomOut(run([a], where, describe), room) });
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
