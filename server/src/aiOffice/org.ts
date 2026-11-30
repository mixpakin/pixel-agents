/**
 * AI Office org charts: per project, who sits above whom.
 *
 * ~/.pixel-agents/ai-office-org.json maps a project (its folder path) to
 * levels, top first; each level lists employees by NAME (names survive
 * restarts, office agent ids do not). Someone on a level may hand work to
 * anyone on a lower level of the same project.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SERVER_JSON_DIR } from '../constants.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';

export type OrgChart = Record<string, string[][]>;

const FILE = 'ai-office-org.json';
const MAX_LEVELS = 6;
const MAX_PER_LEVEL = 20;

function file(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
}

/** Validate one project's levels: names only, no one twice. */
export function parseLevels(raw: unknown): string[][] | null {
  if (!Array.isArray(raw) || raw.length > MAX_LEVELS) return null;
  const seen = new Set<string>();
  const levels: string[][] = [];
  for (const level of raw) {
    if (!Array.isArray(level) || level.length > MAX_PER_LEVEL) return null;
    const names: string[] = [];
    for (const name of level) {
      if (typeof name !== 'string' || !name.trim() || name.length > 60) return null;
      const key = name.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(name.trim());
    }
    levels.push(names);
  }
  return levels;
}

export function loadOrg(): OrgChart {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf-8')) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const org: OrgChart = {};
    for (const [project, levels] of Object.entries(raw)) {
      const parsed = parseLevels(levels);
      if (parsed) org[project] = parsed;
    }
    return org;
  } catch {
    return {};
  }
}

export function saveOrgLevels(project: string, levels: string[][]): void {
  const org = loadOrg();
  org[project] = levels;
  writeJsonAtomic(file(), org);
}

/** Everyone below `name` in this project's chart (empty when not placed). */
export function subordinatesOf(org: OrgChart, project: string, name: string): string[] {
  const levels = org[project] ?? [];
  const key = name.trim().toLowerCase();
  const at = levels.findIndex((level) => level.some((n) => n.toLowerCase() === key));
  if (at < 0) return [];
  return levels.slice(at + 1).flat();
}
