/**
 * Per-project office settings, kept in ~/.pixel-agents/ai-office-project-settings.json.
 * Today one: whether the project's coders skip permission questions — a game
 * can run freely while a live booking system keeps asking.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SERVER_JSON_DIR } from '../constants.js';
import { writeJsonAtomic } from '../jsonFileWatcher.js';

const FILE = 'ai-office-project-settings.json';

export interface ProjectSettings {
  /** Unset: the office-wide Skip Permissions setting decides. */
  skipPermissions?: boolean;
}

function file(): string {
  return path.join(os.homedir(), SERVER_JSON_DIR, FILE);
}

const key = (project: string) => path.resolve(project).toLowerCase();

function load(): Record<string, ProjectSettings> {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf-8')) as unknown;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, ProjectSettings>) : {};
  } catch {
    return {};
  }
}

export function projectSettings(project: string): ProjectSettings {
  const s = load()[key(project)];
  return s && typeof s === 'object' ? { skipPermissions: typeof s.skipPermissions === 'boolean' ? s.skipPermissions : undefined } : {};
}

export function saveProjectSettings(project: string, patch: ProjectSettings): void {
  const all = load();
  const next = { ...projectSettings(project), ...patch };
  if (next.skipPermissions === undefined) delete next.skipPermissions;
  all[key(project)] = next;
  writeJsonAtomic(file(), all);
}
