/**
 * Copilot asks "Do you trust the files in this folder?" in every new folder; a trusted
 * folder covers everything below it. AI Office's projects all live under
 * Desktop\AI-Projekt, so that folder is added to Copilot's own list once
 * (~/.copilot/config.json, `trustedFolders`) — and a new project no longer asks.
 * Only that one folder is added; nothing else in the file changes.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Where the office keeps its projects (as /api/office/project creates them). */
export function projectsRoot(): string {
  const desktop = path.join(os.homedir(), 'Desktop');
  return path.join(fs.existsSync(desktop) ? desktop : os.homedir(), 'AI-Projekt');
}

/** Add the projects folder to Copilot's trusted folders when `dir` is inside it. */
export function trustProjectsForCopilot(dir: string): void {
  const root = path.resolve(projectsRoot());
  const want = path.resolve(dir);
  const inside = want.toLowerCase() === root.toLowerCase() || want.toLowerCase().startsWith(root.toLowerCase() + path.sep);
  if (!inside) return;
  const home = process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
  const file = path.join(home, 'config.json');
  let config: Record<string, unknown> = {};
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    // Not plain JSON we understand: leave the user's file alone.
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    config = parsed as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  const list = Array.isArray(config.trustedFolders) ? (config.trustedFolders as unknown[]) : [];
  const covered = list.some((f) => {
    if (typeof f !== 'string') return false;
    const t = path.resolve(f).toLowerCase();
    return root.toLowerCase() === t || root.toLowerCase().startsWith(t + path.sep);
  });
  if (covered) return;
  config.trustedFolders = [...list, root];
  try {
    fs.mkdirSync(home, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
    fs.renameSync(tmp, file);
    console.log(`[Pixel Agents] Copilot now trusts ${root} (and the projects in it).`);
  } catch (err) {
    console.error('[Pixel Agents] Could not add the projects folder to Copilot\'s trusted folders:', err);
  }
}
