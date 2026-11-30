/**
 * Freebuff the builder: the VD asks for changes to the office (a room 10 × 10,
 * a new wallpaper, a floor, a computer from the picture catalog) and Freebuff
 * builds them piece by piece. Every change is a plan of small steps; the steps
 * are written into layout.json one at a time and broadcast, and the office
 * walks Freebuff's character to each step's tile (GET /api/aioffice/build/state)
 * so it looks like he builds it.
 *
 * Rooms: the main office ("Kontoret": every tile outside the project rooms) and
 * each project's room. A room is a rectangle with a top wall row, side walls and
 * an open bottom, like the bundled office and the project rooms.
 */

import type { FurnitureAsset } from '../../../core/src/assets/manifestUtils.js';
import { writeLayoutToFile } from '../layoutPersistence.js';
import type { Layout, Room } from './projectRooms.js';
import { loadRooms, readLayout, resize, ROOM_H, ROOM_W, saveRooms } from './projectRooms.js';

const VOID = 255;
const WALL = 0;
const MAX = 64;
const isFloor = (t: number | undefined) => t !== undefined && t >= 1 && t <= 9;

export interface Color {
  h: number;
  s: number;
  b: number;
  c: number;
  colorize?: boolean;
}

export interface Rect {
  col: number;
  row: number;
  w: number;
  h: number;
}

export interface BuildRoom {
  id: string;
  name: string;
  rect: Rect;
  /** The project room's registry key (absent for the main office). */
  key?: string;
  /** The Area its floor is marked with (project rooms). */
  area?: string;
  /** An area the VD marked on the map, not a room. */
  marked?: boolean;
}

/** Where a change goes: a room (id or name) or an area marked on the map. */
export type Where = string | Rect;

interface Step {
  at: { col: number; row: number };
  ms: number;
  apply: (l: Layout) => void;
}

export interface Plan {
  title: string;
  reply: string;
  steps: Step[];
  /** Asked before building: it takes something away. */
  confirm?: string;
}

/** One thing in the picture catalog. */
export interface Offer {
  id: string;
  label: string;
  category: string;
  img: string;
  w: number;
  h: number;
  /** Made by the office's AI (Freebuff's own creations). */
  custom?: boolean;
}

/** Custom items Freebuff made: ids start with this, and they live outside the bundled assets. */
export const CUSTOM_PREFIX = 'EGEN_';
export const CATEGORY_NAMES: Record<string, string> = {
  workstations: 'Arbetsplatser',
  desks: 'Skrivbord och bord',
  chairs: 'Stolar och soffor',
  storage: 'Förvaring',
  electronics: 'Elektronik',
  decor: 'Dekor och växter',
  wall: 'På väggen',
  misc: 'Övrigt',
  custom: 'Egna saker (ritade av AI)',
};
const imgOf = (a: FurnitureAsset) =>
  a.id.startsWith(CUSTOM_PREFIX) ? `/api/aioffice/build/img/${a.id}` : `/assets/furniture/${a.groupId ?? a.id}/${a.file}`;

interface Def {
  w: number;
  h: number;
  bg: number;
  wall: boolean;
  surface: boolean;
  desk: boolean;
}

const SV: Record<string, string> = {
  BIN: 'Papperskorg',
  BOOKSHELF: 'Bokhylla',
  CACTUS: 'Kaktus',
  CLOCK: 'Klocka',
  COFFEE: 'Kaffekopp',
  COFFEE_TABLE: 'Soffbord',
  CUSHIONED_BENCH: 'Stoppad pall',
  CUSHIONED_CHAIR: 'Stoppad stol',
  DESK: 'Skrivbord',
  DOUBLE_BOOKSHELF: 'Dubbel bokhylla',
  HANGING_PLANT: 'Hängväxt',
  LARGE_PAINTING: 'Stor tavla',
  LARGE_PLANT: 'Stor växt',
  PC: 'Dator',
  PLANT: 'Växt',
  PLANT_2: 'Växt (rund)',
  POT: 'Kruka',
  SMALL_PAINTING: 'Liten tavla',
  SMALL_PAINTING_2: 'Liten tavla 2',
  SMALL_TABLE: 'Litet bord',
  SOFA: 'Soffa',
  TABLE_FRONT: 'Bord',
  WHITEBOARD: 'Whiteboard',
  WOODEN_BENCH: 'Träbänk',
  WOODEN_CHAIR: 'Trästol',
};

/** Extra words the chat may use for an item. */
const ALIASES: Record<string, string[]> = {
  PC: ['dator', 'datorn', 'datorer', 'pc', 'skärm', 'computer'],
  DESK: ['skrivbord', 'bord'],
  WORKSTATION: ['arbetsplats', 'arbetsplatser', 'plats', 'skrivbordsplats'],
  PLANT: ['växt', 'växter', 'blomma', 'blommor'],
  SOFA: ['soffa', 'soffor'],
  CLOCK: ['klocka'],
  WHITEBOARD: ['whiteboard', 'tavla för att skriva'],
  BOOKSHELF: ['bokhylla', 'hylla'],
  COFFEE: ['kaffe', 'kaffekopp', 'kopp'],
  BIN: ['papperskorg', 'soptunna'],
  LARGE_PAINTING: ['tavla', 'målning', 'konst'],
  WOODEN_CHAIR: ['stol', 'stolar'],
};

export const WALL_PRESETS: Array<{ name: string; color: Color; hex: string }> = [
  { name: 'Vit', color: { h: 220, s: 8, b: 55, c: 0 }, hex: '#e2e4ea' },
  { name: 'Grå', color: { h: 220, s: 8, b: 0, c: 0 }, hex: '#7a7d86' },
  { name: 'Mörkblå', color: { h: 214, s: 30, b: -100, c: -55 }, hex: '#2b3448' },
  { name: 'Blå', color: { h: 210, s: 55, b: 5, c: 0 }, hex: '#3f7fc6' },
  { name: 'Ljusblå', color: { h: 200, s: 60, b: 45, c: 0 }, hex: '#9ad0ee' },
  { name: 'Grön', color: { h: 135, s: 40, b: 0, c: 0 }, hex: '#4d9a63' },
  { name: 'Mint', color: { h: 160, s: 45, b: 45, c: 0 }, hex: '#a3e2cd' },
  { name: 'Gul', color: { h: 48, s: 75, b: 30, c: 0 }, hex: '#e9cd5a' },
  { name: 'Orange', color: { h: 28, s: 75, b: 10, c: 0 }, hex: '#e2832f' },
  { name: 'Röd', color: { h: 0, s: 60, b: 0, c: 0 }, hex: '#cc3333' },
  { name: 'Rosa', color: { h: 335, s: 60, b: 40, c: 0 }, hex: '#ee9cbf' },
  { name: 'Lila', color: { h: 270, s: 45, b: 0, c: 0 }, hex: '#8046b9' },
  { name: 'Brun', color: { h: 25, s: 40, b: -35, c: 0 }, hex: '#6d4a2f' },
  { name: 'Beige', color: { h: 35, s: 35, b: 40, c: 0 }, hex: '#dcc6a4' },
  { name: 'Svart', color: { h: 230, s: 10, b: -80, c: 0 }, hex: '#1c1d22' },
];

const COLOR_WORDS: Record<string, string> = {
  vit: 'Vit', vitt: 'Vit', vita: 'Vit', white: 'Vit',
  grå: 'Grå', grått: 'Grå', gråa: 'Grå', grey: 'Grå', gray: 'Grå',
  mörkblå: 'Mörkblå', mörkblått: 'Mörkblå', marinblå: 'Mörkblå', navy: 'Mörkblå',
  blå: 'Blå', blått: 'Blå', blåa: 'Blå', blue: 'Blå',
  ljusblå: 'Ljusblå', ljusblått: 'Ljusblå', himmelsblå: 'Ljusblå', turkos: 'Ljusblå',
  grön: 'Grön', grönt: 'Grön', gröna: 'Grön', green: 'Grön',
  mint: 'Mint', mintgrön: 'Mint', ljusgrön: 'Mint',
  gul: 'Gul', gult: 'Gul', gula: 'Gul', yellow: 'Gul',
  orange: 'Orange',
  röd: 'Röd', rött: 'Röd', röda: 'Röd', red: 'Röd',
  rosa: 'Rosa', pink: 'Rosa',
  lila: 'Lila', purple: 'Lila', violett: 'Lila',
  brun: 'Brun', brunt: 'Brun', bruna: 'Brun', trä: 'Brun', brown: 'Brun',
  beige: 'Beige',
  svart: 'Svart', svarta: 'Svart', black: 'Svart',
};

/** Floor patterns 1-9 and what they look like (the bundled floors/floor_<n-1>.png). */
export const FLOOR_PATTERNS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

/** A hex colour as the HSBC the office colours tiles with. */
export function hexToColor(hex: string): Color | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  return { h, s: Math.round(s * 100), b: Math.round((l - 0.5) * 200), c: 0 };
}

/** A colour named in Swedish (or English), a preset name, or a hex code. */
export function colorFrom(word: string): Color | null {
  const w = word.trim().toLowerCase();
  const preset = WALL_PRESETS.find((p) => p.name.toLowerCase() === w) ?? WALL_PRESETS.find((p) => p.name === COLOR_WORDS[w]);
  if (preset) return { ...preset.color };
  return hexToColor(w);
}

const baseType = (type: string) => type.split(':')[0];

// ── The catalog ──────────────────────────────────────────────

export class Catalog {
  private defs = new Map<string, Def>();
  private assets = new Map<string, FurnitureAsset>();
  offers: Offer[] = [];

  constructor(assets: FurnitureAsset[]) {
    for (const a of assets) {
      this.assets.set(a.id, a);
      this.defs.set(a.id, {
        w: a.footprintW,
        h: a.footprintH,
        bg: a.backgroundTiles ?? 0,
        wall: !!a.canPlaceOnWalls,
        surface: !!a.canPlaceOnSurfaces,
        desk: !!a.isDesk,
      });
    }
    // One offer per item (a group's front, else its first), never an "on" state or animation frame.
    const groups = new Map<string, FurnitureAsset[]>();
    for (const a of assets) {
      if (a.state === 'on' || (a.frame ?? 0) > 0) continue;
      const g = a.groupId ?? a.id;
      groups.set(g, [...(groups.get(g) ?? []), a]);
    }
    for (const [g, members] of groups) {
      const pick =
        members.find((m) => m.orientation === 'front') ?? members.find((m) => !m.orientation) ?? members[0];
      const custom = pick.id.startsWith(CUSTOM_PREFIX);
      this.offers.push({
        id: pick.id,
        label: SV[g] ?? SV[pick.id] ?? pick.label ?? pick.name ?? pick.id,
        category: custom ? 'custom' : (CATEGORY_NAMES[pick.category] ? pick.category : 'misc'),
        img: imgOf(pick),
        w: pick.footprintW,
        h: pick.footprintH,
        custom,
      });
    }
    if (this.defs.has('DESK_FRONT') && this.defs.has('PC_FRONT_OFF')) {
      const chair = this.defs.has('CUSHIONED_BENCH') ? 'CUSHIONED_BENCH' : undefined;
      if (chair) {
        this.offers.unshift({
          id: 'WORKSTATION',
          label: 'Arbetsplats (bord + dator + stol)',
          category: 'workstations',
          img: this.offers.find((o) => o.id === 'PC_FRONT_OFF')?.img ?? '',
          w: 3,
          h: 3,
        });
      }
    }
    this.offers.sort((a, b) => (a.id === 'WORKSTATION' ? -1 : b.id === 'WORKSTATION' ? 1 : a.label.localeCompare(b.label, 'sv')));
  }

  /** The ways a placed item can face, in turn order (front, side, back, side mirrored). */
  rotations(type: string): string[] {
    const a = this.assets.get(baseType(type));
    if (!a?.groupId) return [type];
    const members = [...this.assets.values()].filter((x) => x.groupId === a.groupId && x.state !== 'on' && !(x.frame ?? 0) && x.orientation);
    const by = (o: string) => members.find((x) => x.orientation === o)?.id;
    const out: string[] = [];
    const front = by('front');
    const side = by('side') ?? by('right');
    const back = by('back');
    if (front) out.push(front);
    if (side) out.push(side);
    if (back) out.push(back);
    if (side && members.find((x) => x.id === side)?.mirrorSide) out.push(`${side}:left`);
    return out.length ? out : [type];
  }

  /** The raw asset (for drawing a variant of it). */
  raw(type: string): FurnitureAsset | undefined {
    return this.assets.get(baseType(type));
  }

  /** How a placed item is drawn on the page's map: its picture and size in tiles. */
  asset(type: string): { w: number; h: number; img: string } | undefined {
    const a = this.assets.get(baseType(type));
    return a ? { w: a.width / 16, h: a.height / 16, img: imgOf(a) } : undefined;
  }

  def(type: string): Def | undefined {
    return this.defs.get(baseType(type));
  }

  /** The offer a word names ("dator", "växt", "PLANT"), best match first. */
  find(word: string): Offer | undefined {
    const w = word.trim().toLowerCase();
    if (!w) return undefined;
    const byId = this.offers.find((o) => o.id.toLowerCase() === w);
    if (byId) return byId;
    for (const [id, words] of Object.entries(ALIASES)) {
      if (words.some((x) => x === w || w.startsWith(x))) {
        const o = this.offers.find((x) => x.id === id || x.id.startsWith(`${id}_`) || x.id === `${id}_FRONT`);
        if (o) return o;
      }
    }
    return this.offers.find((o) => o.label.toLowerCase() === w) ?? this.offers.find((o) => o.label.toLowerCase().includes(w));
  }

  label(type: string): string {
    const t = baseType(type);
    const o = this.offers.find((x) => x.id === t) ?? this.offers.find((x) => t.startsWith(x.id.split('_')[0]));
    return o?.label ?? t;
  }
}

// ── Layout helpers ───────────────────────────────────────────

const clone = (l: Layout): Layout => JSON.parse(JSON.stringify(l)) as Layout;
const idx = (l: Layout, c: number, r: number) => r * l.cols + c;
const inGrid = (l: Layout, c: number, r: number) => c >= 0 && r >= 0 && c < l.cols && r < l.rows;
const tile = (l: Layout, c: number, r: number) => (inGrid(l, c, r) ? l.tiles[idx(l, c, r)] : VOID);
const inRect = (rc: Rect, c: number, r: number) => c >= rc.col && c < rc.col + rc.w && r >= rc.row && r < rc.row + rc.h;
const overlaps = (a: Rect, b: Rect) =>
  a.col < b.col + b.w && b.col < a.col + a.w && a.row < b.row + b.h && b.row < a.row + a.h;
const grow = (rc: Rect, n: number): Rect => ({ col: rc.col - n, row: rc.row - n, w: rc.w + 2 * n, h: rc.h + 2 * n });

function setTile(l: Layout, c: number, r: number, t: number, color: unknown, area: string | null | undefined): void {
  if (!inGrid(l, c, r)) return;
  const i = idx(l, c, r);
  l.tiles[i] = t;
  if (!l.tileColors) l.tileColors = new Array(l.cols * l.rows).fill(null);
  l.tileColors[i] = t === VOID ? null : (color ?? null);
  if (area !== undefined) {
    if (!l.areaTiles) l.areaTiles = new Array(l.cols * l.rows).fill(null);
    l.areaTiles[i] = t === VOID ? null : area;
  }
  if (t === VOID && l.carpetTiles) l.carpetTiles[i] = null;
}

function ensureSize(l: Layout, cols: number, rows: number): void {
  if (cols > l.cols || rows > l.rows) resize(l, Math.min(MAX, Math.max(cols, l.cols)), Math.min(MAX, Math.max(rows, l.rows)));
}

function ensureSizeFor(l: Layout, rc: Rect): void {
  ensureSize(l, rc.col + rc.w + 1, rc.row + rc.h + 1);
}

/** A tile colour as the page's map shows it (the office's own colour maths, roughly). */
export function colorHex(c: Color | null, fallback: string, wall: boolean): string {
  if (!c) return fallback;
  let l = wall ? 0.5 : 0.45;
  if (c.c) l = 0.5 + (l - 0.5) * ((100 + c.c) / 100);
  l = Math.max(0, Math.min(1, l + c.b / 200));
  const s = Math.max(0, Math.min(1, c.s / 100));
  const k = (n: number) => (n + c.h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => Math.round((l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))) * 255).toString(16).padStart(2, '0');
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** The most common value among `values` (ignoring undefined), or undefined. */
function mostCommon<T>(values: T[]): T | undefined {
  const counts = new Map<string, { v: T; n: number }>();
  for (const v of values) {
    if (v === undefined) continue;
    const k = JSON.stringify(v);
    const e = counts.get(k);
    if (e) e.n++;
    else counts.set(k, { v, n: 1 });
  }
  let best: { v: T; n: number } | undefined;
  for (const e of counts.values()) if (!best || e.n > best.n) best = e;
  return best?.v;
}

// ── The builder ──────────────────────────────────────────────

export class OfficeBuilder {
  constructor(private catalog: () => Catalog) {}

  /** The rooms Freebuff can work on: the main office first, then the project rooms. */
  rooms(l: Layout | null = readLayout()): BuildRoom[] {
    const projects = Object.entries(loadRooms()).map(([key, r]) => ({
      id: key,
      key,
      name: r.label,
      area: r.label,
      rect: { col: r.col, row: r.row, w: r.w ?? ROOM_W, h: r.h ?? ROOM_H },
    }));
    const out: BuildRoom[] = [];
    if (l) {
      let minC = MAX, minR = MAX, maxC = -1, maxR = -1;
      for (let r = 0; r < l.rows; r++) {
        for (let c = 0; c < l.cols; c++) {
          if (tile(l, c, r) === VOID || projects.some((p) => inRect(p.rect, c, r))) continue;
          minC = Math.min(minC, c); minR = Math.min(minR, r); maxC = Math.max(maxC, c); maxR = Math.max(maxR, r);
        }
      }
      if (maxC >= 0) out.push({ id: 'kontoret', name: 'Kontoret', rect: { col: minC, row: minR, w: maxC - minC + 1, h: maxR - minR + 1 } });
    }
    return [...out, ...projects];
  }

  /** A room by id or name, or the area the VD marked on the map. */
  room(id: Where, l: Layout | null = readLayout()): BuildRoom | undefined {
    if (typeof id === 'object') {
      const rect = { col: Math.max(0, Math.round(id.col)), row: Math.max(0, Math.round(id.row)), w: Math.max(1, Math.round(id.w)), h: Math.max(1, Math.round(id.h)) };
      if (rect.col + rect.w > MAX || rect.row + rect.h > MAX) return undefined;
      return { id: 'area', name: 'det markerade området', rect, marked: true };
    }
    const all = this.rooms(l);
    return all.find((r) => r.id === id) ?? all.find((r) => r.name.toLowerCase() === id.toLowerCase());
  }

  /** The room's floor inside its walls: width × height. */
  static inner(room: BuildRoom): { w: number; h: number } {
    return { w: room.rect.w - 2, h: room.rect.h - 1 };
  }

  // ── Plans ──

  resize(roomId: Where, innerW: number, innerH: number): Plan | { error: string } {
    const l0 = readLayout();
    if (!l0) return { error: 'kontoret har ingen layout än' };
    const room = this.room(roomId, l0);
    if (!room) return { error: 'det rummet finns inte' };
    if (room.marked) return { error: 'ett markerat område byggs om med "Bygg rum här" – storlek gäller rummen' };
    const W = Math.round(innerW) + 2;
    const H = Math.round(innerH) + 1;
    if (innerW < 3 || innerH < 3) return { error: 'ett rum måste vara minst 3 × 3 rutor' };
    const old = room.rect;
    const nr: Rect = { col: old.col, row: old.row, w: W, h: H };
    if (nr.col + nr.w > MAX || nr.row + nr.h > MAX)
      return { error: `så stort får inte plats – kontoret kan vara högst ${MAX} × ${MAX} rutor (rummet börjar på ruta ${old.col}, ${old.row})` };
    const steps: Step[] = [];
    const l = clone(l0);
    ensureSize(l, nr.col + nr.w + 1, nr.row + nr.h + 1);
    if (l.cols !== l0.cols || l.rows !== l0.rows) {
      const cols = l.cols, rows = l.rows;
      steps.push({ at: { col: old.col + 1, row: old.row + 1 }, ms: 300, apply: (x) => ensureSize(x, cols, rows) });
    }
    // Rooms in the way move out of it.
    const others = this.rooms(l0).filter((r) => r.id !== room.id);
    const moved: string[] = [];
    for (const o of others) {
      if (!overlaps(grow(nr, 1), o.rect)) continue;
      if (!o.key) return { error: 'Kontoret står i vägen – prova en mindre storlek' };
      const spot = this.findRoomSpot(l, o.rect, [grow(nr, 1)]);
      if (!spot) return { error: `${o.name} står i vägen och det finns ingen plats att flytta det till` };
      const move = this.moveRoomStep(o, spot);
      move.apply(l);
      steps.push(move);
      moved.push(o.name);
    }
    // Something that isn't a room in the way: refuse.
    for (let r = nr.row; r < nr.row + nr.h; r++) {
      for (let c = nr.col; c < nr.col + nr.w; c++) {
        if (inRect(old, c, r)) continue;
        if (tile(l, c, r) !== VOID) return { error: `något som inte hör till ${room.name} står i vägen (ruta ${c}, ${r})` };
      }
    }
    // What the room's floor and walls look like now.
    const wallColor = mostCommon(this.tilesOf(l0, old).filter((t) => t.t === WALL).map((t) => t.color)) ?? null;
    const floors = this.tilesOf(l0, old).filter((t) => isFloor(t.t) && !this.onBorder(old, t.c, t.r));
    const floorTile = mostCommon(floors.map((t) => t.t)) ?? 1;
    const floorColor = mostCommon(floors.map((t) => t.color)) ?? null;
    const area = room.area ?? null;
    // Furniture that the new walls cut off: moved inside, else taken away.
    const final = clone(l);
    const desired = (c: number, r: number): { t: number; color: unknown } | null => {
      if (inRect(nr, c, r)) {
        if (this.onBorder(nr, c, r)) return { t: WALL, color: wallColor };
        if (inRect(old, c, r) && !this.onBorder(old, c, r)) return null; // inside before: keep
        return { t: floorTile, color: floorColor };
      }
      if (inRect(old, c, r)) return { t: VOID, color: null };
      return null;
    };
    const changes: Array<{ c: number; r: number; t: number; color: unknown }> = [];
    const union: Rect = {
      col: old.col,
      row: old.row,
      w: Math.max(old.col + old.w, nr.col + nr.w) - old.col,
      h: Math.max(old.row + old.h, nr.row + nr.h) - old.row,
    };
    for (let r = union.row; r < union.row + union.h; r++) {
      const cols: number[] = [];
      for (let c = union.col; c < union.col + union.w; c++) cols.push(c);
      if ((r - union.row) % 2 === 1) cols.reverse(); // snake: walk back and forth
      for (const c of cols) {
        const d = desired(c, r);
        if (!d) continue;
        if (tile(l, c, r) === d.t && JSON.stringify(l.tileColors?.[idx(l, c, r)] ?? null) === JSON.stringify(d.color ?? null)) continue;
        changes.push({ c, r, ...d });
        setTile(final, c, r, d.t, d.color, d.t === VOID ? null : this.onBorder(nr, c, r) ? null : area);
      }
    }
    const removed: string[] = [];
    const moves: Step[] = [];
    for (const f of [...final.furniture]) {
      const def = this.catalog().def(f.type);
      if (!def || !inRect(union, f.col, f.row)) continue;
      if (this.fits(final, f, def, f.uid)) continue;
      final.furniture = final.furniture.filter((x) => x.uid !== f.uid);
      const spot = this.findSpot(final, { col: nr.col, row: nr.row, w: nr.w, h: nr.h }, f.type);
      const label = this.catalog().label(f.type);
      if (spot) {
        final.furniture.push({ ...f, col: spot.col, row: spot.row });
        moves.push({
          at: spot,
          ms: 900,
          apply: (x) => {
            const it = x.furniture.find((y) => y.uid === f.uid);
            if (it) { it.col = spot.col; it.row = spot.row; }
          },
        });
      } else {
        removed.push(label);
        moves.push({ at: { col: f.col, row: f.row }, ms: 700, apply: (x) => { x.furniture = x.furniture.filter((y) => y.uid !== f.uid); } });
      }
    }
    steps.push(...moves);
    // Tiles, three at a time along a row.
    for (let i = 0; i < changes.length; ) {
      const batch = [changes[i]];
      while (batch.length < 3 && i + batch.length < changes.length && changes[i + batch.length].r === changes[i].r) batch.push(changes[i + batch.length]);
      i += batch.length;
      steps.push({
        at: { col: batch[0].c, row: batch[0].r },
        ms: 900,
        apply: (x) => {
          for (const ch of batch) {
            setTile(x, ch.c, ch.r, ch.t, ch.color, ch.t === VOID ? null : this.onBorder(nr, ch.c, ch.r) ? null : area);
          }
        },
      });
    }
    if (room.key) {
      const key = room.key;
      steps.push({
        at: { col: nr.col + 1, row: nr.row + 1 },
        ms: 100,
        apply: () => {
          const rooms = loadRooms();
          if (rooms[key]) { rooms[key].w = W; rooms[key].h = H; saveRooms(rooms); }
        },
      });
    }
    const from = OfficeBuilder.inner(room);
    const bigger = innerW * innerH >= from.w * from.h;
    if (!changes.length && !moves.length) return { error: `${room.name} är redan ${innerW} × ${innerH}` };
    let reply = `Okej! Jag bygger om ${room.name} från ${from.w} × ${from.h} till ${innerW} × ${innerH} rutor – ${changes.length} rutor att lägga.`;
    if (moved.length) reply += ` ${moved.join(' och ')} står i vägen, så jag flyttar ${moved.length > 1 ? 'dem' : 'det'} först.`;
    const plan: Plan = { title: `${room.name} → ${innerW} × ${innerH}`, reply, steps };
    if (!bigger || removed.length) {
      plan.confirm =
        `Det här gör ${room.name} mindre (${from.w} × ${from.h} → ${innerW} × ${innerH})` +
        (removed.length ? ` och jag måste ta bort: ${removed.join(', ')}` : '') +
        '. Skriv "ja" så bygger jag, eller tryck Bygg.';
    }
    return plan;
  }

  paintWalls(roomId: Where, color: Color, colorName: string): Plan | { error: string } {
    const l = readLayout();
    const room = l && this.room(roomId, l);
    if (!l || !room) return { error: 'det rummet finns inte' };
    // A wall is drawn a tile taller than the tile it stands on: marking the wall you see
    // takes in the row above it, so a marked area looks one row further down too.
    const rect = room.marked ? { ...room.rect, h: room.rect.h + 1 } : room.rect;
    const cells = this.tilesOf(l, rect).filter((t) => t.t === WALL);
    if (!cells.length) return { error: room.marked ? 'det finns ingen vägg i det du markerat – dra över själva väggen' : `${room.name} har inga väggar` };
    return {
      title: `Tapet i ${room.name}: ${colorName}`,
      reply: `Snyggt val! Jag tapetserar ${room.name} i ${colorName.toLowerCase()} – ${cells.length} väggbitar.`,
      steps: this.paintSteps(cells, (x, c) => setTile(x, c.c, c.r, WALL, color, undefined)),
    };
  }

  paintFloor(roomId: Where, pattern: number | null, color: Color | null, what: string): Plan | { error: string } {
    const l = readLayout();
    const room = l && this.room(roomId, l);
    if (!l || !room) return { error: 'det rummet finns inte' };
    ensureSizeFor(l, room.rect);
    const cells = this.tilesOf(l, room.rect).filter((t) => isFloor(t.t) || (room.marked && t.t === VOID));
    if (!cells.length) return { error: `${room.name} har inget golv` };
    return {
      title: `Golv i ${room.name}: ${what}`,
      reply: `Okej! Nytt golv i ${room.name} (${what.toLowerCase()}) – ${cells.length} rutor.`,
      steps: this.paintSteps(cells, (x, c) => {
        ensureSizeFor(x, room.rect);
        const t = tile(x, c.c, c.r);
        if (!isFloor(t) && !(room.marked && t === VOID)) return;
        const i = idx(x, c.c, c.r);
        setTile(x, c.c, c.r, pattern ?? (isFloor(t) ? t : 1), color ?? x.tileColors?.[i] ?? null, undefined);
      }),
    };
  }

  add(roomId: Where, offerId: string, count: number, color?: Color | null, colorName?: string): Plan | { error: string } {
    const l0 = readLayout();
    const room = l0 && this.room(roomId, l0);
    if (!l0 || !room) return { error: 'det rummet finns inte' };
    const offer = this.catalog().offers.find((o) => o.id === offerId);
    if (!offer) return { error: 'den saken finns inte i katalogen' };
    const l = clone(l0);
    const steps: Step[] = [];
    let placed = 0;
    for (let n = 0; n < Math.max(1, Math.min(10, count)); n++) {
      const items = offer.id === 'WORKSTATION' ? this.workstation(l, room.rect) : this.single(l, room.rect, offer.id);
      if (!items) break;
      placed++;
      if (color) for (const it of items) if (it.type !== 'DESK_FRONT' && it.type !== 'CUSHIONED_BENCH') it.color = color;
      for (const it of items) {
        l.furniture.push(it);
        steps.push({ at: { col: it.col, row: it.row }, ms: 1300, apply: (x) => { if (!x.furniture.some((y) => y.uid === it.uid)) x.furniture.push(it); } });
      }
    }
    if (!placed) return { error: `det finns ingen ledig plats för ${offer.label.toLowerCase()} i ${room.name} – gör rummet större först` };
    const what = (placed > 1 ? `${placed} × ${offer.label.toLowerCase()}` : offer.label.toLowerCase()) + (color && colorName ? ` (${colorName.toLowerCase()})` : '');
    return {
      title: `${room.name}: ${what}`,
      reply: `Kommer! Jag hämtar ${what} och ställer i ${room.name}.` + (placed < count ? ` Det fick bara plats med ${placed}.` : ''),
      steps,
    };
  }

  remove(roomId: Where, word: string): Plan | { error: string } {
    const l = readLayout();
    const room = l && this.room(roomId, l);
    if (!l || !room) return { error: 'det rummet finns inte' };
    const w = word.trim().toLowerCase();
    // Anything that reaches into the room or area (a picture's anchor sits above its wall).
    const inside = (f: { type: string; col: number; row: number }) => {
      const d = this.catalog().def(f.type);
      return overlaps(grow(room.rect, 0), { col: f.col, row: f.row, w: d?.w ?? 1, h: d?.h ?? 1 });
    };
    const here = l.furniture.filter(inside);
    let hits: typeof here;
    if (/^(allt|alla|alltihop|allting|möbler|möblerna|saker|sakerna|grejer|grejerna|det här|det)$/.test(w) || !w) {
      hits = here;
    } else if (/vägg|tavl|på väggen|målning/.test(w)) {
      hits = here.filter((f) => this.catalog().def(f.type)?.wall);
    } else {
      const offer = this.catalog().find(w);
      const want = (offer?.id ?? w).toUpperCase().split('_')[0];
      hits = here.filter((f) => baseType(f.type).startsWith(want) || this.catalog().label(f.type).toLowerCase().includes(w));
    }
    if (!hits.length) {
      const names = [...new Set(here.map((f) => this.catalog().label(f.type).toLowerCase()))];
      return {
        error: names.length
          ? `jag hittar ingen "${word}" i ${room.name}. Där finns: ${names.slice(0, 12).join(', ')}. Vilken menar du?`
          : `det står inget i ${room.name} att ta bort`,
      };
    }
    return {
      title: `${room.name}: ta bort ${this.catalog().label(hits[0].type).toLowerCase()}`,
      reply: `Okej, jag bär ut ${new Set(hits.map((f) => this.catalog().label(f.type))).size > 1 ? `${hits.length} saker` : `${hits.length > 1 ? `${hits.length} st ` : ''}${this.catalog().label(hits[0].type).toLowerCase()}`} från ${room.name}.`,
      confirm: hits.length > 2 ? `Det är ${hits.length} saker. Skriv "ja" så tar jag bort dem.` : undefined,
      steps: hits.map((f) => ({ at: { col: f.col, row: f.row }, ms: 800, apply: (x: Layout) => { x.furniture = x.furniture.filter((y) => y.uid !== f.uid); } })),
    };
  }

  /** Walls round the marked area (a top wall row and the sides) and floor inside. */
  buildRoomAt(where: Where, wallColor: Color | null, floor: number | null, floorColor: Color | null): Plan | { error: string } {
    const l0 = readLayout();
    const room = l0 && this.room(where, l0);
    if (!l0 || !room) return { error: 'markera först ett område på kartan' };
    const rc = room.rect;
    if (rc.w < 3 || rc.h < 3) return { error: 'ett rum måste vara minst 3 × 3 rutor med väggar' };
    const l = clone(l0);
    ensureSizeFor(l, rc);
    const cells: Array<{ c: number; r: number; t: number; color: unknown }> = [];
    for (let r = rc.row; r < rc.row + rc.h; r++) {
      const cols: number[] = [];
      for (let c = rc.col; c < rc.col + rc.w; c++) cols.push(c);
      if ((r - rc.row) % 2 === 1) cols.reverse();
      for (const c of cols) {
        const wall = this.onBorder(rc, c, r);
        const t = wall ? WALL : (floor ?? (isFloor(tile(l, c, r)) ? tile(l, c, r) : 1));
        const color = wall ? (wallColor ?? { h: 214, s: 30, b: -100, c: -55 }) : (floorColor ?? (isFloor(tile(l, c, r)) ? l.tileColors?.[idx(l, c, r)] : null) ?? { h: 35, s: 25, b: -10, c: -10 });
        cells.push({ c, r, t, color });
      }
    }
    // Furniture on the new walls goes.
    const gone = l.furniture.filter((f) => {
      const d = this.catalog().def(f.type);
      if (!d || d.wall) return false;
      for (let r = d.bg; r < d.h; r++) for (let c = 0; c < d.w; c++) if (inRect(rc, f.col + c, f.row + r) && this.onBorder(rc, f.col + c, f.row + r)) return true;
      return false;
    });
    const steps: Step[] = gone.map((f) => ({ at: { col: f.col, row: f.row }, ms: 700, apply: (x: Layout) => { x.furniture = x.furniture.filter((y) => y.uid !== f.uid); } }));
    steps.push(...this.paintSteps(cells, (x, c) => {
      ensureSizeFor(x, rc);
      const cell = cells.find((y) => y.c === c.c && y.r === c.r)!;
      setTile(x, c.c, c.r, cell.t, cell.color, null);
    }).map((s) => ({ ...s, ms: 900 })));
    return {
      title: `Nytt rum ${rc.w - 2} × ${rc.h - 1}`,
      reply: `Okej! Jag bygger ett rum här: väggar runt om och ${rc.w - 2} × ${rc.h - 1} rutor golv.` + (gone.length ? ` ${gone.length} saker står där väggarna ska och åker ut.` : ''),
      confirm: gone.length ? `${gone.length} saker står där väggarna ska (${gone.map((f) => this.catalog().label(f.type)).join(', ')}). Skriv "ja" så bygger jag ändå.` : undefined,
      steps,
    };
  }

  /** Empty the marked area: tiles to nothing, its things taken out. */
  clearArea(where: Where): Plan | { error: string } {
    const l = readLayout();
    const room = l && this.room(where, l);
    if (!l || !room || !room.marked) return { error: 'markera först ett område på kartan' };
    const rc = room.rect;
    const things = l.furniture.filter((f) => inRect(rc, f.col, f.row));
    const cells = this.tilesOf(l, rc).filter((t) => t.t !== VOID);
    if (!things.length && !cells.length) return { error: 'området är redan tomt' };
    const steps: Step[] = things.map((f) => ({ at: { col: f.col, row: f.row }, ms: 700, apply: (x: Layout) => { x.furniture = x.furniture.filter((y) => y.uid !== f.uid); } }));
    steps.push(...this.paintSteps(cells, (x, c) => setTile(x, c.c, c.r, VOID, null, null)));
    return {
      title: `Riv ${rc.w} × ${rc.h}`,
      reply: `Okej, jag river området: ${cells.length} rutor${things.length ? ` och ${things.length} saker` : ''}.`,
      confirm: `Det här river ${cells.length} rutor${things.length ? ` och tar bort ${things.length} saker` : ''} i det markerade området. Skriv "ja" så river jag (det går att ångra).`,
      steps,
    };
  }

  /** The layout as the page's map draws it: tile colours and the things on them. */
  map(): {
    cols: number;
    rows: number;
    tiles: Array<string | null>;
    furniture: Array<{ uid: string; type: string; col: number; row: number; w: number; h: number; img: string; label: string; flip: boolean; tinted: boolean }>;
  } | null {
    const l = readLayout();
    if (!l) return null;
    const tiles = l.tiles.map((t, i) => {
      if (t === VOID) return null;
      const c = l.tileColors?.[i] as Color | null | undefined;
      return colorHex(c ?? null, t === WALL ? '#3a3d52' : '#8c8478', t === WALL);
    });
    return {
      cols: l.cols,
      rows: l.rows,
      tiles,
      furniture: l.furniture
        .map((f) => {
          const a = this.catalog().asset(f.type);
          if (!a) return null;
          return { uid: f.uid, type: f.type, col: f.col, row: f.row, w: a.w, h: a.h, img: a.img, label: this.catalog().label(f.type), flip: f.type.endsWith(':left'), tinted: !!f.color };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null),
    };
  }

  // ── One placed thing: colour, move, turn, swap, take away ──

  private item(uid: string): { l: Layout; f: Layout['furniture'][number] } | { error: string } {
    const l = readLayout();
    const f = l?.furniture.find((x) => x.uid === uid);
    if (!l || !f) return { error: 'den saken finns inte längre' };
    return { l, f };
  }

  recolor(uid: string, color: Color | null, colorName: string): Plan | { error: string } {
    const it = this.item(uid);
    if ('error' in it) return it;
    const label = this.catalog().label(it.f.type);
    return {
      title: `${label}: ${colorName}`,
      reply: color ? `Fixar! Jag målar ${label.toLowerCase()} i ${colorName.toLowerCase()}.` : `Okej, ${label.toLowerCase()} får sina egna färger tillbaka.`,
      steps: [{ at: { col: it.f.col, row: it.f.row }, ms: 1200, apply: (x) => { const y = x.furniture.find((z) => z.uid === uid); if (y) { if (color) y.color = color; else delete y.color; } } }],
    };
  }

  moveItem(uid: string, col: number, row: number): Plan | { error: string } {
    const it = this.item(uid);
    if ('error' in it) return it;
    const d = this.catalog().def(it.f.type);
    if (!d) return { error: 'den saken känner jag inte igen' };
    // Aim at the tile clicked: the thing's foot lands there.
    const at = { col: col, row: d.wall ? row - d.h + 1 : row - d.bg };
    const moved = { ...it.f, ...at };
    if (!this.fits(it.l, moved, d, uid)) return { error: 'den får inte plats där (något står i vägen, eller det är vägg/tomt)' };
    const label = this.catalog().label(it.f.type);
    const riders = d.desk ? this.ridersOf(it.l, it.f) : [];
    return {
      title: `Flytta ${label.toLowerCase()}`,
      reply: `Jag bär ${label.toLowerCase()} dit${riders.length ? ` (med det som står på)` : ''}.`,
      steps: [
        { at: { col: it.f.col, row: it.f.row }, ms: 900, apply: () => {} },
        { at, ms: 1400, apply: (x) => {
          const dc = at.col - it.f.col, dr = at.row - it.f.row;
          for (const y of x.furniture) if (y.uid === uid || riders.includes(y.uid)) { y.col += dc; y.row += dr; }
        } },
      ],
    };
  }

  /** Surface things standing on a desk (they move with it). */
  private ridersOf(l: Layout, desk: { col: number; row: number; type: string }): string[] {
    const d = this.catalog().def(desk.type);
    if (!d) return [];
    return l.furniture
      .filter((f) => this.catalog().def(f.type)?.surface && f.col >= desk.col && f.col < desk.col + d.w && f.row >= desk.row && f.row < desk.row + d.h)
      .map((f) => f.uid);
  }

  rotateItem(uid: string): Plan | { error: string } {
    const it = this.item(uid);
    if ('error' in it) return it;
    const turns = this.catalog().rotations(it.f.type);
    if (turns.length < 2) return { error: `${this.catalog().label(it.f.type).toLowerCase()} går inte att vrida` };
    const i = turns.indexOf(it.f.type);
    // The first way that fits where it stands.
    for (let k = 1; k < turns.length; k++) {
      const next = turns[(Math.max(0, i) + k) % turns.length];
      const d = this.catalog().def(next);
      if (!d) continue;
      if (!this.fits(it.l, { ...it.f, type: next }, d, uid)) continue;
      return {
        title: `Vrid ${this.catalog().label(it.f.type).toLowerCase()}`,
        reply: `Jag vrider på ${this.catalog().label(it.f.type).toLowerCase()}.`,
        steps: [{ at: { col: it.f.col, row: it.f.row }, ms: 1000, apply: (x) => { const y = x.furniture.find((z) => z.uid === uid); if (y) y.type = next; } }],
      };
    }
    return { error: 'den får inte plats vriden där – flytta den först' };
  }

  deleteItem(uid: string): Plan | { error: string } {
    const it = this.item(uid);
    if ('error' in it) return it;
    const label = this.catalog().label(it.f.type);
    const d = this.catalog().def(it.f.type);
    const riders = d?.desk ? this.ridersOf(it.l, it.f) : [];
    return {
      title: `Ta bort ${label.toLowerCase()}`,
      reply: `Okej, jag bär ut ${label.toLowerCase()}${riders.length ? ' och det som stod på' : ''}.`,
      steps: [{ at: { col: it.f.col, row: it.f.row }, ms: 1000, apply: (x) => { x.furniture = x.furniture.filter((y) => y.uid !== uid && !riders.includes(y.uid)); } }],
    };
  }

  replaceItem(uid: string, offerId: string): Plan | { error: string } {
    const it = this.item(uid);
    if ('error' in it) return it;
    const offer = this.catalog().offers.find((o) => o.id === offerId);
    if (!offer || offer.id === 'WORKSTATION') return { error: 'välj en enskild sak att byta till' };
    const d = this.catalog().def(offer.id);
    if (!d) return { error: 'den saken känner jag inte igen' };
    const without = { ...it.l, furniture: it.l.furniture.filter((y) => y.uid !== uid) } as Layout;
    const spot = this.fits(without, { ...it.f, type: offer.id }, d) ? { col: it.f.col, row: it.f.row } : this.findSpot(without, grow({ col: it.f.col, row: it.f.row, w: 1, h: 1 }, 3), offer.id);
    if (!spot) return { error: `${offer.label.toLowerCase()} får inte plats där` };
    const old = this.catalog().label(it.f.type);
    return {
      title: `Byt ${old.toLowerCase()} mot ${offer.label.toLowerCase()}`,
      reply: `Jag byter ut ${old.toLowerCase()} mot ${offer.label.toLowerCase()}.`,
      steps: [
        { at: { col: it.f.col, row: it.f.row }, ms: 900, apply: (x) => { x.furniture = x.furniture.filter((y) => y.uid !== uid); } },
        { at: spot, ms: 1300, apply: (x) => { x.furniture.push({ uid: `fb-${offer.id.toLowerCase()}-${Date.now().toString(36)}`, type: offer.id, ...spot }); } },
      ],
    };
  }

  // ── Where people can stand (Freebuff sends the office's people places) ──

  /** The floor inside a room (or the whole marked area). */
  floorOf(where: Where): Rect | null {
    const room = this.room(where);
    if (!room) return null;
    return room.marked ? room.rect : { col: room.rect.col + 1, row: room.rect.row + 1, w: room.rect.w - 2, h: room.rect.h - 1 };
  }

  /** The footprint of the thing a word names ("soffan", "kaffe"), the one in `prefer` first. */
  thingRect(word: string, prefer?: Where): { rect: Rect; label: string } | null {
    const l = readLayout();
    if (!l) return null;
    const w = word.toLowerCase();
    const offer = this.catalog().find(w);
    const want = (offer?.id ?? w).toUpperCase().split('_')[0];
    const hits = l.furniture.filter((f) => baseType(f.type).startsWith(want) || this.catalog().label(f.type).toLowerCase().includes(w));
    if (!hits.length) return null;
    const area = prefer ? this.room(prefer)?.rect : undefined;
    const f = (area && hits.find((h) => inRect(area, h.col, h.row))) || hits[0];
    const d = this.catalog().def(f.type);
    return { rect: { col: f.col, row: f.row, w: d?.w ?? 1, h: d?.h ?? 1 }, label: this.catalog().label(f.type) };
  }

  /** `n` free floor tiles in or round `target`, closest first. */
  spotsNear(target: Rect, n: number): Array<{ col: number; row: number }> {
    const l = readLayout();
    if (!l || n <= 0) return [];
    const occ = this.occupancy(l).floor;
    const cx = target.col + (target.w - 1) / 2;
    const cy = target.row + (target.h - 1) / 2;
    const out: Array<{ col: number; row: number; d: number }> = [];
    const pad = 6;
    for (let r = target.row - pad; r < target.row + target.h + pad; r++) {
      for (let c = target.col - pad; c < target.col + target.w + pad; c++) {
        if (!isFloor(tile(l, c, r)) || occ.has(`${c},${r}`)) continue;
        const inside = inRect(target, c, r) ? 0 : 100;
        out.push({ col: c, row: r, d: inside + Math.abs(c - cx) + Math.abs(r - cy) });
      }
    }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, n).map(({ col, row }) => ({ col, row }));
  }

  /** The room's things, for the chat AI (and the page). */
  contents(roomId: Where): string[] {
    const l = readLayout();
    const room = l && this.room(roomId, l);
    if (!l || !room) return [];
    return l.furniture.filter((f) => inRect(room.rect, f.col, f.row)).map((f) => this.catalog().label(f.type));
  }

  // ── Placement ──

  private onBorder(rc: Rect, c: number, r: number): boolean {
    return r === rc.row || c === rc.col || c === rc.col + rc.w - 1;
  }

  private tilesOf(l: Layout, rc: Rect): Array<{ c: number; r: number; t: number; color: unknown }> {
    const out = [];
    for (let r = rc.row; r < rc.row + rc.h; r++) {
      for (let c = rc.col; c < rc.col + rc.w; c++) {
        if (!inGrid(l, c, r)) continue;
        out.push({ c, r, t: l.tiles[idx(l, c, r)], color: l.tileColors?.[idx(l, c, r)] ?? undefined });
      }
    }
    return out;
  }

  private paintSteps(cells: Array<{ c: number; r: number }>, paint: (l: Layout, cell: { c: number; r: number }) => void): Step[] {
    const steps: Step[] = [];
    for (let i = 0; i < cells.length; ) {
      const batch = [cells[i]];
      while (batch.length < 3 && i + batch.length < cells.length && cells[i + batch.length].r === cells[i].r) batch.push(cells[i + batch.length]);
      i += batch.length;
      steps.push({ at: { col: batch[0].c, row: batch[0].r }, ms: 800, apply: (x) => { for (const c of batch) paint(x, c); } });
    }
    return steps;
  }

  /** Tiles each placed item takes on the floor (background rows excluded), and on walls / desks. */
  private occupancy(l: Layout, skipUid?: string): { floor: Set<string>; wall: Set<string>; surface: Set<string>; desk: Set<string> } {
    const occ = { floor: new Set<string>(), wall: new Set<string>(), surface: new Set<string>(), desk: new Set<string>() };
    for (const f of l.furniture) {
      if (f.uid === skipUid) continue;
      const d = this.catalog().def(f.type);
      if (!d) continue;
      for (let r = 0; r < d.h; r++) {
        for (let c = 0; c < d.w; c++) {
          const k = `${f.col + c},${f.row + r}`;
          if (d.wall) occ.wall.add(k);
          else if (d.surface) occ.surface.add(k);
          else {
            if (d.desk) occ.desk.add(k);
            if (r >= d.bg) occ.floor.add(k);
          }
        }
      }
    }
    return occ;
  }

  private fits(l: Layout, f: { uid: string; type: string; col: number; row: number }, d: Def, skipUid?: string): boolean {
    const occ = this.occupancy(l, skipUid);
    for (let r = 0; r < d.h; r++) {
      for (let c = 0; c < d.w; c++) {
        const cc = f.col + c, rr = f.row + r, k = `${cc},${rr}`;
        const t = tile(l, cc, rr);
        if (d.wall) {
          if (r === d.h - 1 && t !== WALL) return false;
          if (occ.wall.has(k)) return false;
        } else if (d.surface) {
          if (!occ.desk.has(k) && !isFloor(t)) return false;
          if (occ.surface.has(k)) return false;
        } else if (r >= d.bg) {
          if (!isFloor(t) || occ.floor.has(k)) return false;
        } else if (t === VOID) {
          return false;
        }
      }
    }
    return true;
  }

  /** A free spot for one item in the room (front access and some space preferred). */
  private findSpot(l: Layout, rc: Rect, type: string): { col: number; row: number } | null {
    const d = this.catalog().def(type);
    if (!d) return null;
    const occ = this.occupancy(l);
    const spots: Array<{ col: number; row: number; score: number }> = [];
    for (let r = rc.row - (d.wall ? d.h - 1 : 0); r < rc.row + rc.h; r++) {
      for (let c = rc.col; c + d.w <= rc.col + rc.w; c++) {
        if (!this.fits(l, { uid: '', type, col: c, row: r }, d)) continue;
        if (!d.wall && !inRect(rc, c, r + d.bg)) continue;
        let score = Math.random() * 0.5;
        if (d.surface) {
          // On a desk is the point of a PC or a mug.
          if (occ.desk.has(`${c},${r}`)) score += 5;
        } else if (!d.wall) {
          // Someone must still get past: keep the tiles in front free, and stay off the side walls' doorways.
          for (let c2 = c; c2 < c + d.w; c2++) {
            const k = `${c2},${r + d.h}`;
            if (isFloor(tile(l, c2, r + d.h)) && !occ.floor.has(k)) score += 1;
          }
          if (c > rc.col + 1 && c + d.w < rc.col + rc.w - 1) score += 1;
          for (let rr = r + d.bg; rr < r + d.h; rr++) {
            if (occ.floor.has(`${c - 1},${rr}`) || occ.floor.has(`${c + d.w},${rr}`)) score -= 0.7;
          }
        }
        spots.push({ col: c, row: r, score });
      }
    }
    spots.sort((a, b) => b.score - a.score);
    return spots[0] ?? null;
  }

  private single(l: Layout, rc: Rect, type: string): Array<{ uid: string; type: string; col: number; row: number; color?: unknown }> | null {
    const spot = this.findSpot(l, rc, type);
    if (!spot) return null;
    return [{ uid: `fb-${type.toLowerCase()}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, type, ...spot }];
  }

  /** Desk + PC + chair, as the project rooms set them out. */
  private workstation(l: Layout, rc: Rect): Array<{ uid: string; type: string; col: number; row: number; color?: unknown }> | null {
    const id = `fb-ws-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const desk = this.catalog().def('DESK_FRONT');
    const chair = this.catalog().def('CUSHIONED_BENCH');
    if (!desk || !chair) return null;
    for (let r = rc.row; r + 3 <= rc.row + rc.h; r++) {
      for (let c = rc.col; c + 3 <= rc.col + rc.w; c++) {
        const items = [
          { uid: `${id}-desk`, type: 'DESK_FRONT', col: c, row: r },
          { uid: `${id}-pc`, type: 'PC_FRONT_OFF', col: c + 1, row: r },
          { uid: `${id}-chair`, type: 'CUSHIONED_BENCH', col: c + 1, row: r + 2 },
        ];
        if (!this.fits(l, items[0], desk)) continue;
        const withDesk = { ...l, furniture: [...l.furniture, items[0]] };
        if (!this.fits(withDesk as Layout, items[2], chair)) continue;
        // The chair needs a way in: the tile below it free.
        if (!isFloor(tile(l, c + 1, r + 3))) continue;
        if (this.occupancy(withDesk as Layout).floor.has(`${c + 1},${r + 3}`)) continue;
        return items;
      }
    }
    return null;
  }

  // ── Moving whole rooms ──

  private findRoomSpot(l: Layout, rc: Rect, reserved: Rect[]): { col: number; row: number } | null {
    const free = (c: number, r: number) => (c < 0 || r < 0 || tile(l, c, r) === VOID || inRect(rc, c, r)) && !reserved.some((x) => inRect(x, c, r));
    for (let r = 0; r + rc.h <= MAX; r++) {
      for (let c = 0; c + rc.w <= MAX; c++) {
        let ok = true;
        for (let rr = r - 1; rr <= r + rc.h && ok; rr++) for (let cc = c - 1; cc <= c + rc.w && ok; cc++) if (!free(cc, rr)) ok = false;
        if (ok && !(c === rc.col && r === rc.row)) return { col: c, row: r };
      }
    }
    return null;
  }

  private moveRoomStep(room: BuildRoom, to: { col: number; row: number }): Step {
    const from = room.rect;
    return {
      at: { col: to.col + 1, row: to.row + 1 },
      ms: 1800,
      apply: (x) => {
        ensureSize(x, to.col + from.w + 1, to.row + from.h + 1);
        const cells = this.tilesOf(x, from).map((t) => ({ ...t, area: x.areaTiles?.[idx(x, t.c, t.r)] ?? null }));
        for (const t of cells) setTile(x, t.c, t.r, VOID, null, null);
        for (const t of cells) setTile(x, t.c - from.col + to.col, t.r - from.row + to.row, t.t, t.color ?? null, t.area);
        for (const f of x.furniture) {
          if (inRect(from, f.col, f.row)) { f.col += to.col - from.col; f.row += to.row - from.row; }
        }
        if (room.key) {
          const rooms = loadRooms();
          if (rooms[room.key]) { rooms[room.key].col = to.col; rooms[room.key].row = to.row; saveRooms(rooms); }
        }
      },
    };
  }
}

// ── Running the plans ────────────────────────────────────────

/** A plan made when its turn comes, so it sees what the jobs before it built. */
export type PlanMaker = () => Plan | { error: string };

export interface BuildLogEntry {
  id: number;
  from: string;
  text: string;
  ts: number;
}

/** Runs plans one step at a time, saves before each so it can be undone, and keeps the build chat. */
export class BuildRunner {
  private queue: PlanMaker[] = [];
  private current: { plan: Plan; done: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private undo: Array<{ layout: Layout; rooms: Record<string, Room>; title: string }> = [];
  target: { col: number; row: number } | null = null;
  log: BuildLogEntry[] = [];
  private nextId = 1;

  constructor(private onLayout: (layout: Layout) => void) {}

  say(from: string, text: string): void {
    this.log.push({ id: this.nextId++, from, text, ts: Date.now() });
    if (this.log.length > 200) this.log.splice(0, this.log.length - 200);
  }

  start(make: PlanMaker): void {
    this.queue.push(make);
    if (!this.current) this.next();
  }

  view(): { title: string; done: number; total: number } | null {
    return this.current ? { title: this.current.plan.title, done: this.current.done, total: this.current.plan.steps.length } : null;
  }

  get queued(): number {
    return this.queue.length;
  }

  get busy(): boolean {
    return this.current !== null;
  }

  get canUndo(): boolean {
    return this.undo.length > 0;
  }

  stop(quiet = false): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const was = this.current;
    this.queue = [];
    this.current = null;
    this.target = null;
    if (was && !quiet) this.say('Freebuff', `Jag lägger ner verktygen – ${was.done} av ${was.plan.steps.length} steg hann bli klara.`);
  }

  undoLast(): string | null {
    this.stop(true);
    const snap = this.undo.pop();
    if (!snap) return null;
    writeLayoutToFile(snap.layout);
    saveRooms(snap.rooms);
    this.onLayout(snap.layout);
    return snap.title;
  }

  private next(): void {
    this.current = null;
    while (this.queue.length) {
      const made = this.queue.shift()!();
      if ('error' in made) {
        this.say('Freebuff', made.error.endsWith('?') ? made.error.charAt(0).toUpperCase() + made.error.slice(1) : `Det går inte: ${made.error}.`);
        continue;
      }
      this.say('Freebuff', made.reply);
      const before = readLayout();
      if (before) {
        this.undo.push({ layout: before, rooms: loadRooms(), title: made.title });
        if (this.undo.length > 10) this.undo.shift();
      }
      this.current = { plan: made, done: 0 };
      this.tick();
      return;
    }
    this.target = null;
  }

  private tick(): void {
    const cur = this.current;
    if (!cur) return;
    const step = cur.plan.steps[cur.done];
    if (!step) {
      this.say('Freebuff', `Klart: ${cur.plan.title}! 🔨`);
      this.next();
      return;
    }
    this.target = step.at;
    // Freebuff walks there first: the step lands a moment later.
    this.timer = setTimeout(() => {
      try {
        const l = readLayout();
        if (l) {
          step.apply(l);
          writeLayoutToFile(l);
          this.onLayout(l);
        }
      } catch (err) {
        console.error('[AI Office] build step failed:', err);
      }
      cur.done++;
      this.tick();
    }, step.ms);
  }
}
