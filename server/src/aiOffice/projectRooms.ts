/**
 * A room in the office for every project: walls, a floor of its own colour
 * and three workstations (desk + PC + chair), marked as an Area named after the
 * project and mapped to the project's Directory — so the agents working in the
 * project's folder (the office starts them there) take their seats in it.
 * The room stays until the project is deleted or removed from the office.
 *
 * Rooms are written into ~/.pixel-agents/layout.json (the layout every office
 * draws) and remembered in ~/.pixel-agents/ai-office-rooms.json, so a room is
 * made once and taken out exactly where it was put.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { readConfig, writeConfig } from '../configPersistence.js';
import { SERVER_JSON_DIR } from '../constants.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';
import { readLayoutFromFile, writeLayoutToFile } from '../layoutPersistence.js';

const FILE = 'ai-office-rooms.json';
const VOID = 255;
const WALL = 0;
const FLOOR = 1;
/** The room with its walls: a top wall row, side walls, 9 × 7 floor. */
export const ROOM_W = 11;
export const ROOM_H = 8;
const MAX_COLS = 64;
const MAX_ROWS = 64;
const WALL_COLOR = { h: 214, s: 30, b: -100, c: -55 };
const ROOM_HUES = [200, 140, 30, 280, 340, 60, 170, 0, 240, 100];

export interface Room {
  label: string;
  col: number;
  row: number;
  hue: number;
  /** Outer size (walls included); absent = the standard ROOM_W × ROOM_H. Freebuff resizes rooms. */
  w?: number;
  h?: number;
}

export interface Layout {
  version: 1;
  cols: number;
  rows: number;
  tiles: number[];
  furniture: Array<{ uid: string; type: string; col: number; row: number; color?: unknown }>;
  tileColors?: Array<unknown | null>;
  carpetTiles?: Array<unknown | null>;
  areas?: Array<{ label: string; color: string }>;
  areaTiles?: Array<string | null>;
  [key: string]: unknown;
}

function roomsFile(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
}

export function loadRooms(): Record<string, Room> {
  try {
    const raw = JSON.parse(fs.readFileSync(roomsFile(), 'utf-8')) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, Room>) : {};
  } catch {
    return {};
  }
}

export function saveRooms(rooms: Record<string, Room>): void {
  writeJsonAtomic(roomsFile(), rooms);
}

export const roomKey = (projectPath: string) => path.resolve(projectPath).toLowerCase();

function hslHex(h: number, s: number, l: number): string {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** The layout grown to `cols` × `rows` (new tiles empty). */
export function resize(layout: Layout, cols: number, rows: number): void {
  const remap = <T>(arr: T[] | undefined, fill: T): T[] => {
    const out: T[] = new Array(cols * rows).fill(fill);
    if (!arr) return out;
    for (let r = 0; r < layout.rows; r++) {
      for (let c = 0; c < layout.cols; c++) out[r * cols + c] = arr[r * layout.cols + c] ?? fill;
    }
    return out;
  };
  layout.tiles = remap(layout.tiles, VOID);
  layout.tileColors = remap(layout.tileColors, null);
  if (layout.carpetTiles) layout.carpetTiles = remap(layout.carpetTiles, null);
  layout.areaTiles = remap(layout.areaTiles, null);
  layout.cols = cols;
  layout.rows = rows;
}

/** A spot of empty tiles (with a one-tile margin) for a room, or null. */
function findSpot(layout: Layout): { col: number; row: number } | null {
  const free = (c: number, r: number) =>
    c < 0 || r < 0 || c >= layout.cols || r >= layout.rows || layout.tiles[r * layout.cols + c] === VOID;
  for (let r = 0; r + ROOM_H <= layout.rows; r++) {
    for (let c = 0; c + ROOM_W <= layout.cols; c++) {
      let ok = true;
      for (let rr = r - 1; rr <= r + ROOM_H && ok; rr++) {
        for (let cc = c - 1; cc <= c + ROOM_W && ok; cc++) if (!free(cc, rr)) ok = false;
      }
      if (ok && !layout.furniture.some((f) => f.col >= c - 1 && f.col <= c + ROOM_W && f.row >= r - 1 && f.row <= r + ROOM_H)) {
        return { col: c, row: r };
      }
    }
  }
  return null;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'projekt';
}

function build(layout: Layout, room: Room): void {
  const { col, row, hue, label } = room;
  const floorColor = { h: hue, s: 30, b: -15, c: -15 };
  for (let r = 0; r < ROOM_H; r++) {
    for (let c = 0; c < ROOM_W; c++) {
      const i = (row + r) * layout.cols + (col + c);
      const wall = r === 0 || c === 0 || c === ROOM_W - 1;
      layout.tiles[i] = wall ? WALL : FLOOR;
      layout.tileColors![i] = wall ? WALL_COLOR : floorColor;
      layout.areaTiles![i] = wall ? null : label;
    }
  }
  const id = `room-${slug(label)}-${Date.now().toString(36)}`;
  // Three workstations along the top: desk, a PC on it facing the chair below.
  for (let k = 0; k < 3; k++) {
    const c = col + 1 + k * 3;
    layout.furniture.push({ uid: `${id}-desk${k}`, type: 'DESK_FRONT', col: c, row: row + 2 });
    layout.furniture.push({ uid: `${id}-pc${k}`, type: 'PC_FRONT_OFF', col: c + 1, row: row + 2 });
    layout.furniture.push({ uid: `${id}-chair${k}`, type: 'CUSHIONED_BENCH', col: c + 1, row: row + 4 });
  }
  layout.furniture.push({ uid: `${id}-plant0`, type: 'PLANT', col: col + 1, row: row + 6 });
  layout.furniture.push({ uid: `${id}-plant1`, type: 'PLANT', col: col + ROOM_W - 2, row: row + 6 });
  layout.areas = [...(layout.areas ?? []).filter((a) => a.label !== label), { label, color: hslHex(hue, 0.7, 0.55) }];
}

function clear(layout: Layout, room: Room): void {
  const W = room.w ?? ROOM_W;
  const H = room.h ?? ROOM_H;
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      if (room.row + r >= layout.rows || room.col + c >= layout.cols) continue;
      const i = (room.row + r) * layout.cols + (room.col + c);
      layout.tiles[i] = VOID;
      if (layout.tileColors) layout.tileColors[i] = null;
      if (layout.carpetTiles) layout.carpetTiles[i] = null;
      if (layout.areaTiles) layout.areaTiles[i] = null;
    }
  }
  layout.furniture = layout.furniture.filter(
    (f) => !(f.col >= room.col && f.col < room.col + W && f.row >= room.row && f.row < room.row + H),
  );
  layout.areas = (layout.areas ?? []).filter((a) => a.label !== room.label);
}

export function readLayout(): Layout | null {
  const raw = readLayoutFromFile() as Layout | null;
  if (!raw || raw.version !== 1 || !Array.isArray(raw.tiles)) return null;
  if (!raw.tileColors) raw.tileColors = new Array(raw.cols * raw.rows).fill(null);
  if (!raw.areaTiles) raw.areaTiles = new Array(raw.cols * raw.rows).fill(null);
  return raw;
}

/** The area mapping: the project's Directory (its name) → the room's Area. */
function setMapping(directoryName: string, label: string | null): void {
  const cfg = readConfig();
  const mappings = { ...(cfg.standalone.areaMappings ?? {}) };
  if (label) mappings[directoryName] = [label];
  else delete mappings[directoryName];
  cfg.standalone.areaMappings = mappings;
  writeConfig(cfg);
}

export interface RoomChange {
  layout: Record<string, unknown>;
  mappings: Record<string, string[]>;
}

/** Make the project's room if it has none. Returns what changed, or null. */
export function ensureRoom(projectPath: string, projectName: string): RoomChange | null {
  const rooms = loadRooms();
  if (rooms[roomKey(projectPath)]) return null;
  const layout = readLayout();
  if (!layout) return null;
  let spot = findSpot(layout);
  if (!spot) {
    if (layout.cols + ROOM_W + 1 <= MAX_COLS) resize(layout, layout.cols + ROOM_W + 1, Math.max(layout.rows, ROOM_H));
    else if (layout.rows + ROOM_H + 1 <= MAX_ROWS) resize(layout, layout.cols, layout.rows + ROOM_H + 1);
    else return null; // the office is full (64 × 64)
    spot = findSpot(layout);
    if (!spot) return null;
  }
  const taken = new Set((layout.areas ?? []).map((a) => a.label));
  let label = projectName.slice(0, 30);
  for (let n = 2; taken.has(label); n++) label = `${projectName.slice(0, 26)} ${n}`;
  const room: Room = { label, ...spot, hue: ROOM_HUES[Object.keys(rooms).length % ROOM_HUES.length] };
  build(layout, room);
  writeLayoutToFile(layout, { reportToWatchers: true });
  rooms[roomKey(projectPath)] = room;
  saveRooms(rooms);
  setMapping(projectName, label);
  return { layout, mappings: readConfig().standalone.areaMappings ?? {} };
}

/** Take the project's room out of the office. Returns what changed, or null. */
export function removeRoom(projectPath: string, projectName: string): RoomChange | null {
  const rooms = loadRooms();
  const room = rooms[roomKey(projectPath)];
  if (!room) return null;
  delete rooms[roomKey(projectPath)];
  saveRooms(rooms);
  setMapping(projectName, null);
  const layout = readLayout();
  if (!layout) return null;
  clear(layout, room);
  writeLayoutToFile(layout, { reportToWatchers: true });
  return { layout, mappings: readConfig().standalone.areaMappings ?? {} };
}
