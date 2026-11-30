/**
 * Who takes part in each project's chat (names of office staff, chat AIs and
 * coders alike), chosen in the project chat and kept per project in
 * ~/.pixel-agents/ai-office-project-members.json. A project nobody chose for
 * starts with DEFAULT_MEMBERS (those of them that work in the office).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SERVER_JSON_DIR } from '../constants.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';

const FILE = 'ai-office-project-members.json';
export const DEFAULT_MEMBERS = ['freebuff', 'mix gemini', 'nvidia'];

function file(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
}

function load(): Record<string, string[]> {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf-8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(v)) out[k] = v.filter((n): n is string => typeof n === 'string').slice(0, 50);
    }
    return out;
  } catch {
    return {};
  }
}

/** The chosen members of a project's chat, out of the office's current names. */
export function projectMembers(project: string, officeNames: string[]): string[] {
  const saved = load()[project];
  const wanted = (saved ?? DEFAULT_MEMBERS).map((n) => n.toLowerCase());
  return officeNames.filter((n) => wanted.includes(n.toLowerCase()));
}

/** A project made again under an old name starts with the default members. */
export function clearProjectMembers(project: string): void {
  const all = load();
  if (!(project in all)) return;
  delete all[project];
  writeJsonAtomic(file(), all);
}

export function saveProjectMembers(project: string, names: string[]): void {
  const all = load();
  all[project] = [...new Set(names.map((n) => n.trim()).filter(Boolean))].slice(0, 50);
  writeJsonAtomic(file(), all);
}
