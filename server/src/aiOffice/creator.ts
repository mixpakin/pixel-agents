/**
 * Freebuff makes things the catalog doesn't have: a chat AI draws the item as
 * pixel art (a palette + rows of letters), and it is saved as an ordinary
 * furniture asset in ~/.pixel-agents/egna-saker/assets/furniture/<ID>/ — an
 * external asset directory, so every office loads it like the bundled ones.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { PNG } from 'pngjs';

import { readConfig, writeConfig } from '../configPersistence.js';
import { SERVER_JSON_DIR } from '../constants.js';
import { CUSTOM_PREFIX } from './builder.js';

const TILE = 16;
const CATEGORIES = ['desks', 'chairs', 'storage', 'electronics', 'decor', 'wall', 'misc'];

/** The external asset directory Freebuff's things live in (its root, above assets/). */
export function customRoot(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, 'egna-saker');
}

function itemsDir(): string {
  return path.join(customRoot(), 'assets', 'furniture');
}

/** Make sure the office loads the custom directory. */
function registerRoot(): void {
  const cfg = readConfig();
  const root = customRoot();
  if (!cfg.externalAssetDirectories.some((d) => path.resolve(d) === path.resolve(root))) {
    cfg.externalAssetDirectories = [...cfg.externalAssetDirectories, root];
    writeConfig(cfg);
  }
}

export function customImage(id: string): Buffer | null {
  if (!/^[A-Z0-9_]+$/.test(id) || !id.startsWith(CUSTOM_PREFIX)) return null;
  try {
    return fs.readFileSync(path.join(itemsDir(), id, `${id}.png`));
  } catch {
    return null;
  }
}

export function deleteCustom(id: string): boolean {
  if (!/^[A-Z0-9_]+$/.test(id) || !id.startsWith(CUSTOM_PREFIX)) return false;
  const dir = path.join(itemsDir(), id);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

/** What a variant is built from: an item of the office's own art, its pixels as hex colours. */
export interface Base {
  id: string;
  name: string;
  category: string;
  sprite: string[][];
  footprintW: number;
  footprintH: number;
  wall: boolean;
  surface: boolean;
  backgroundTiles: number;
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** The base as a palette + rows of letters, the form the AI answers in. */
function encode(base: Base): { palette: Record<string, string>; rows: string[] } {
  const byHex = new Map<string, string>();
  const rows = base.sprite.map((row) =>
    row
      .map((hex) => {
        if (!hex) return '.';
        let k = byHex.get(hex);
        if (!k) {
          k = LETTERS[byHex.size] ?? '.';
          byHex.set(hex, k);
        }
        return k;
      })
      .join(''),
  );
  return { palette: Object.fromEntries([...byHex].map(([hex, k]) => [k, hex])), rows };
}

/** The instructions: make a version of an existing piece, in the office's own style. */
export function variantPrompt(base: Base): string {
  const { palette, rows } = encode(base);
  return [
    'Du är pixelkonstnär för AI Office: ett mysigt pixelkontor i 3/4-vy uppifrån. Allt ska se ut som kontorets egna saker.',
    `Här är kontorets egen bild av "${base.name}" (${rows[0]?.length ?? 0} × ${rows.length} pixlar). "." = genomskinligt, bokstäverna = färger ur paletten:`,
    `palett: ${JSON.stringify(palette)}`,
    ...rows,
    'Gör en NY VERSION av den efter VD:ns önskan – samma storlek, samma vinkel, samma stil (mörk kontur, 2-3 nyanser, ljus uppifrån vänster).',
    'Byt färger och ändra gärna detaljer (en dekal, RGB-list, mönster, annan skärmbild, kuddar…), men behåll formen så den passar in.',
    'Svara ENDAST med JSON:',
    '{"namn":"kort svenskt namn","färgbyten":{"#gammalhex":"#nyhex",...},"palett":{"bokstav":"#hex",...},"pixlar":["rad 1",...]}',
    '"färgbyten" krävs alltid (minst färgerna som ändras). "pixlar" (samma antal rader och tecken som ovan) är valfritt – bara om du ändrar formen eller lägger till detaljer.',
  ].join('\n');
}

/** Turn the AI's answer into the variant's pixels, or null when it gave nothing usable. */
export function variantPixels(answer: string, base: Base): { name: string; sprite: string[][] } | { error: string } {
  const m = /\{[\s\S]*\}/.exec(answer);
  if (!m) return { error: 'AI:n svarade inte med en ritning' };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(m[0]) as Record<string, unknown>;
  } catch {
    return { error: 'AI:ns ritning gick inte att läsa' };
  }
  const H = base.sprite.length;
  const W = base.sprite[0]?.length ?? 0;
  const hex = (v: unknown) => {
    const x = typeof v === 'string' ? /^#?([0-9a-f]{6})$/i.exec(v.trim()) : null;
    return x ? `#${x[1].toUpperCase()}` : null;
  };
  // Pixels redrawn: used when they keep the base's shape (an AI that drew something else entirely is ignored).
  let sprite: string[][] | null = null;
  const palette = new Map<string, string>();
  if (raw.palett && typeof raw.palett === 'object') {
    for (const [k, v] of Object.entries(raw.palett as Record<string, unknown>)) {
      const h = hex(v);
      if (k.length === 1 && k !== '.' && h) palette.set(k, h);
    }
  }
  const rows = Array.isArray(raw.pixlar) ? raw.pixlar.filter((r): r is string => typeof r === 'string') : [];
  if (rows.length === H && palette.size) {
    const drawn = rows.map((r) => Array.from({ length: W }, (_, x) => palette.get(r[x] ?? '.') ?? ''));
    let both = 0, either = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const a = !!base.sprite[y][x], b = !!drawn[y][x];
        if (a || b) either++;
        if (a && b) both++;
      }
    }
    if (either && both / either >= 0.6) sprite = drawn;
  }
  // Else (and always as the fallback): the base with its colours swapped.
  if (!sprite) {
    const swaps = new Map<string, string>();
    if (raw['färgbyten'] && typeof raw['färgbyten'] === 'object') {
      for (const [k, v] of Object.entries(raw['färgbyten'] as Record<string, unknown>)) {
        const from = hex(k), to = hex(v);
        if (from && to) swaps.set(from, to);
      }
    }
    if (!swaps.size) return { error: 'AI:n ändrade ingenting' };
    sprite = base.sprite.map((row) =>
      row.map((px) => {
        if (!px) return '';
        const rgb = px.slice(0, 7).toUpperCase();
        const to = swaps.get(rgb);
        return to ? to + px.slice(7) : px;
      }),
    );
  }
  const name = (typeof raw.namn === 'string' ? raw.namn : `${base.name} (egen)`).trim().slice(0, 40) || `${base.name} (egen)`;
  return { name, sprite };
}

/** Save a variant as its own furniture asset: same size and placement as its base. */
export function saveVariant(name: string, sprite: string[][], base: Base): Drawn {
  const H = sprite.length;
  const W = sprite[0]?.length ?? 0;
  const png = new PNG({ width: W, height: H });
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const px = sprite[y][x];
      const i = (y * W + x) * 4;
      if (!px) {
        png.data[i + 3] = 0;
        continue;
      }
      png.data[i] = parseInt(px.slice(1, 3), 16);
      png.data[i + 1] = parseInt(px.slice(3, 5), 16);
      png.data[i + 2] = parseInt(px.slice(5, 7), 16);
      png.data[i + 3] = px.length >= 9 ? parseInt(px.slice(7, 9), 16) : 255;
    }
  }
  const id = newId(name);
  const dir = path.join(itemsDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.png`), PNG.sync.write(png));
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify(
      {
        id,
        name,
        category: base.category,
        type: 'asset',
        canPlaceOnWalls: base.wall,
        canPlaceOnSurfaces: base.surface,
        backgroundTiles: base.backgroundTiles,
        width: W,
        height: H,
        footprintW: base.footprintW,
        footprintH: base.footprintH,
      },
      null,
      2,
    ),
  );
  registerRoot();
  return { id, name };
}

function newId(name: string): string {
  const slug = name
    .toUpperCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 20);
  return `${CUSTOM_PREFIX}${slug || 'SAK'}_${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
}

export const DRAW_PROMPT = [
  'Du är en pixelkonstnär för ett mysigt pixelkontor i 3/4-vy uppifrån (som Stardew Valley / gamla Pokémon). En ruta är 16 × 16 pixlar.',
  'Rita EN sak som VD:n ber om. Svara ENDAST med JSON:',
  '{"namn":"kort svenskt namn","kategori":"desks|chairs|storage|electronics|decor|wall|misc","placering":"golv|vagg|bord","bredd":rutor 1-3,"hojd":rutor 1-3,"palett":{"a":"#rrggbb",...},"pixlar":["rad 1","rad 2",...]}',
  'Regler: "pixlar" har exakt 16*hojd rader, varje rad exakt 16*bredd tecken. "." = genomskinligt, andra tecken = färg ur paletten (högst 12 färger, ett tecken var).',
  'Saken fyller bilden nedtill och står på marken (nedersta raderna); luft ovanför är genomskinlig. Mörk kontur (1 pixel) runt saken, 2-3 nyanser per färg för ljus och skugga, ljus uppifrån vänster.',
  'Storlek: en dator/kopp/lampa på bord = 1×1 eller 1×2 och placering "bord"; stol/växt = 1×2; skrivbord/soffa = 2-3 bred, 2 hög; tavla/klocka/fönster = placering "vagg".',
].join('\n');

export interface Drawn {
  id: string;
  name: string;
}

/** Turn the AI's answer into a PNG + manifest. Returns the new item, or an error. */
export function saveDrawing(answer: string): Drawn | { error: string } {
  const m = /\{[\s\S]*\}/.exec(answer);
  if (!m) return { error: 'AI:n ritade ingenting (inget JSON-svar)' };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(m[0]) as Record<string, unknown>;
  } catch {
    return { error: 'AI:ns ritning gick inte att läsa' };
  }
  const fw = Math.max(1, Math.min(3, Math.round(Number(raw.bredd) || 1)));
  const fh = Math.max(1, Math.min(3, Math.round(Number(raw.hojd) || 1)));
  const W = fw * TILE;
  const H = fh * TILE;
  const palette = new Map<string, [number, number, number]>();
  if (raw.palett && typeof raw.palett === 'object') {
    for (const [k, v] of Object.entries(raw.palett as Record<string, unknown>)) {
      const hex = typeof v === 'string' ? /^#?([0-9a-f]{6})$/i.exec(v.trim()) : null;
      if (k.length === 1 && k !== '.' && hex) {
        const n = parseInt(hex[1], 16);
        palette.set(k, [(n >> 16) & 255, (n >> 8) & 255, n & 255]);
      }
    }
  }
  if (!palette.size) return { error: 'ritningen saknade färger' };
  let rows = Array.isArray(raw.pixlar) ? raw.pixlar.filter((r): r is string => typeof r === 'string') : [];
  if (rows.length < 4) return { error: 'ritningen var tom' };
  // Too many rows: keep the bottom (the thing stands on the ground); too few: air on top.
  if (rows.length > H) rows = rows.slice(rows.length - H);
  while (rows.length < H) rows.unshift('');
  const png = new PNG({ width: W, height: H });
  let opaque = 0;
  for (let y = 0; y < H; y++) {
    const row = rows[y];
    // Off by a few columns: centre it.
    const pad = Math.max(0, Math.floor((W - row.length) / 2));
    for (let x = 0; x < W; x++) {
      const ch = row[x - pad + Math.max(0, Math.floor((row.length - W) / 2))];
      const rgb = ch ? palette.get(ch) : undefined;
      const i = (y * W + x) * 4;
      if (rgb) {
        png.data[i] = rgb[0];
        png.data[i + 1] = rgb[1];
        png.data[i + 2] = rgb[2];
        png.data[i + 3] = 255;
        opaque++;
      } else {
        png.data[i + 3] = 0;
      }
    }
  }
  if (opaque < W * H * 0.08) return { error: 'ritningen blev nästan tom – prova att beskriva saken lite mer' };
  const name = (typeof raw.namn === 'string' ? raw.namn : 'Egen sak').trim().slice(0, 40) || 'Egen sak';
  const slug = name
    .toUpperCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 20);
  const id = `${CUSTOM_PREFIX}${slug || 'SAK'}_${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
  const place = raw.placering === 'vagg' ? 'wall' : raw.placering === 'bord' ? 'surface' : 'floor';
  const category = place === 'wall' ? 'wall' : CATEGORIES.includes(String(raw.kategori)) ? String(raw.kategori) : 'misc';
  const dir = path.join(itemsDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.png`), PNG.sync.write(png));
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify(
      {
        id,
        name,
        category,
        type: 'asset',
        canPlaceOnWalls: place === 'wall',
        canPlaceOnSurfaces: place === 'surface',
        // A floor thing taller than a tile: its top row is behind (walkable, like the bundled plants).
        backgroundTiles: place === 'floor' && fh >= 2 ? 1 : 0,
        width: W,
        height: H,
        footprintW: fw,
        footprintH: fh,
      },
      null,
      2,
    ),
  );
  registerRoot();
  return { id, name };
}
