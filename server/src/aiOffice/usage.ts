/**
 * How much each chat AI has left: the office counts its own calls, per API
 * key (the services limit a key or project, not one employee), and remembers
 * when a service said "limit reached" (429).
 *
 * The services don't report what is left, so the bar is the office's count
 * against a limit the VD sets per employee (Personal → Gräns), with a default
 * per service. A 429 empties the bar until the limit is likely back.
 * Kept in ~/.pixel-agents/ai-office-usage.json.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SERVER_JSON_DIR } from '../constants.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';

export interface UsageLimit {
  calls: number;
  /** 'day': resets daily (Google: midnight Pacific); 'total': a pool that never resets. */
  period: 'day' | 'total';
}

interface Bucket {
  /** The day the count belongs to ('total' for pools). */
  day: string;
  calls: number;
  /** Empty until this time (a 429). */
  emptyUntil?: number;
  /** Empty for the rest of this day (a daily quota hit). */
  emptyDay?: string;
}

const FILE = 'ai-office-usage.json';
/** A short rate limit (per minute) clears quickly. */
const SHORT_EMPTY_MS = 60_000;

let cache: Record<string, Bucket> | null = null;

function file(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
}

function all(): Record<string, Bucket> {
  if (cache) return cache;
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf-8')) as unknown;
    cache = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, Bucket>) : {};
  } catch {
    cache = {};
  }
  return cache;
}

function save(): void {
  try {
    writeJsonAtomic(file(), all());
  } catch (err) {
    console.error('[Pixel Agents] AI Office usage save failed:', err);
  }
}

const isGoogle = (baseUrl: string) => /generativelanguage\.googleapis\.com/i.test(baseUrl);
const isNvidia = (baseUrl: string) => /integrate\.api\.nvidia\.com/i.test(baseUrl);

/** The bucket a key's calls count in: the service and a fingerprint of the key. */
export function usageKey(baseUrl: string, apiKey: string): string {
  const print = createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
  return `${baseUrl.replace(/\/+$/, '')}|${print}`;
}

/** Today, where the service counts its days (Google: Pacific time). */
function today(baseUrl: string, now: number): string {
  const zone = isGoogle(baseUrl) ? 'America/Los_Angeles' : undefined;
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(now));
}

/** A limit to start from when the VD has set none. */
export function defaultLimit(baseUrl: string): UsageLimit {
  if (isNvidia(baseUrl)) return { calls: 1000, period: 'total' };
  if (isGoogle(baseUrl)) return { calls: 200, period: 'day' };
  // GitHub Models' free tier: the big models allow few requests a day.
  if (/models\.github\.ai/i.test(baseUrl)) return { calls: 50, period: 'day' };
  return { calls: 200, period: 'day' };
}

function bucket(key: string, baseUrl: string, period: UsageLimit['period'], now: number): Bucket {
  const day = period === 'total' ? 'total' : today(baseUrl, now);
  const store = all();
  const b = store[key];
  if (!b || (b.day !== day && period === 'day')) {
    store[key] = { day, calls: 0, ...(b?.emptyUntil && b.emptyUntil > now ? { emptyUntil: b.emptyUntil } : {}) };
  } else if (period === 'total' && b.day !== 'total') {
    b.day = 'total';
  }
  return store[key];
}

export function recordCall(baseUrl: string, apiKey: string, period: UsageLimit['period'], now = Date.now()): void {
  const b = bucket(usageKey(baseUrl, apiKey), baseUrl, period, now);
  b.calls++;
  save();
}

/** The service said "limit reached": empty the bar until it likely returns. */
export function recordLimitHit(
  baseUrl: string,
  apiKey: string,
  period: UsageLimit['period'],
  message: string,
  now = Date.now(),
): void {
  const b = bucket(usageKey(baseUrl, apiKey), baseUrl, period, now);
  if (/per ?day|daily|quota|credit|exhausted/i.test(message)) b.emptyDay = today(baseUrl, now);
  else b.emptyUntil = now + SHORT_EMPTY_MS;
  save();
}

export interface UsageView {
  /** Share left, 0-1. */
  left: number;
  /** Shown on hover. */
  label: string;
}

export function usageView(baseUrl: string, apiKey: string, limit: UsageLimit, now = Date.now()): UsageView {
  const b = bucket(usageKey(baseUrl, apiKey), baseUrl, limit.period, now);
  const per = limit.period === 'day' ? (isGoogle(baseUrl) ? 'idag (nollställs 09:00)' : 'idag') : 'totalt';
  if (b.emptyDay === today(baseUrl, now) || (b.emptyUntil && b.emptyUntil > now)) {
    const when =
      b.emptyUntil && b.emptyUntil > now && b.emptyDay !== today(baseUrl, now)
        ? 'om en minut'
        : isGoogle(baseUrl)
          ? 'kl 09:00 (svensk tid)'
          : 'senare';
    return { left: 0, label: `Gränsen nådd – tillbaka ${when}` };
  }
  const left = Math.max(0, Math.min(1, 1 - b.calls / Math.max(1, limit.calls)));
  return { left, label: `${b.calls} av ${limit.calls} anrop ${per}` };
}
