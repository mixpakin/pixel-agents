/**
 * Install / uninstall our entries in Codex's user hooks file
 * (`$CODEX_HOME/hooks.json`, default `~/.codex/hooks.json`).
 *
 * Same rules as the Claude installer, kept small:
 * - Never rewrite a shape we did not author: an unparseable file, a non-object
 *   `hooks`, or a non-array event list aborts BEFORE anything is written.
 * - Only OUR handlers are added or removed; every other hook stays byte-equal
 *   in meaning. A matcher group is deleted only when our removal emptied it.
 * - One-time backup of the user's original file before our first write.
 * - Atomic write (tmp + rename); a fresh file gets mode 0600.
 *
 * Identity is the Claude provider's rule: the command's first token must end
 * with `/.pixel-agents/hooks/codex-hook.js` (case-insensitive, absolute path).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { HOOK_SCRIPTS_DIR } from '../../../constants.js';
import { bundledScriptPath, copyBundledScript } from '../claude/bundledScripts.js';
import { commandRunsScript } from '../claude/commandIdentity.js';
import {
  CODEX_HOME_DIR_NAME,
  CODEX_HOME_ENV,
  CODEX_HOOK_EVENTS,
  CODEX_HOOK_SCRIPT_NAME,
  CODEX_HOOK_TIMEOUT_S,
  CODEX_HOOKS_BACKUP_SUFFIX,
  CODEX_HOOKS_FILE_NAME,
  CODEX_HOOKS_FRESH_FILE_MODE,
  CODEX_HOOKS_TMP_SUFFIX,
  CODEX_SESSION_END_TIMEOUT_S,
} from './constants.js';

/** One handler inside a matcher group. Unknown fields are kept as they are. */
interface CodexHookHandler {
  type?: unknown;
  command?: unknown;
  timeout?: unknown;
  [key: string]: unknown;
}

/** One matcher group of an event. Unknown fields are kept as they are. */
interface CodexMatcherGroup {
  matcher?: unknown;
  hooks?: unknown;
  [key: string]: unknown;
}

type HooksFile = Record<string, unknown> & { hooks?: Record<string, unknown> };

const OUR_SCRIPT_SUFFIX = `/${HOOK_SCRIPTS_DIR}/${CODEX_HOOK_SCRIPT_NAME}`.toLowerCase();

/** Codex's home: $CODEX_HOME, else ~/.codex. */
export function codexHome(): string {
  const fromEnv = process.env[CODEX_HOME_ENV];
  return fromEnv && fromEnv.trim() ? fromEnv : path.join(os.homedir(), CODEX_HOME_DIR_NAME);
}

/** The user-level hooks file we edit. */
export function codexHooksFilePath(): string {
  return path.join(codexHome(), CODEX_HOOKS_FILE_NAME);
}

/** The command we write: `node "<home>/.pixel-agents/hooks/codex-hook.js"`. */
export function makeCodexHookCommand(): string {
  return `node "${bundledScriptPath(CODEX_HOOK_SCRIPT_NAME)}"`;
}

/** Our matcher group for one event (no matcher = every tool / every time). */
export function makeCodexHookGroup(event: string): CodexMatcherGroup {
  return {
    hooks: [
      {
        type: 'command',
        command: makeCodexHookCommand(),
        timeout: event === 'SessionEnd' ? CODEX_SESSION_END_TIMEOUT_S : CODEX_HOOK_TIMEOUT_S,
      },
    ],
  };
}

/** True when a handler runs our script. */
export function isOurCodexHandler(handler: unknown): boolean {
  if (typeof handler !== 'object' || handler === null || Array.isArray(handler)) return false;
  const command = (handler as CodexHookHandler).command;
  return typeof command === 'string' && commandRunsScript(command, [OUR_SCRIPT_SUFFIX]);
}

/** Copy the bundled hook script to ~/.pixel-agents/hooks/codex-hook.js. */
export function copyCodexHookScript(packageRoot: string): boolean {
  return copyBundledScript(packageRoot, CODEX_HOOK_SCRIPT_NAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read hooks.json. `null` = no file. Throws on a file we must not touch. */
export function readCodexHooksFile(filePath = codexHooksFilePath()): HooksFile | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (text.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${filePath} is not valid JSON; Pixel Agents left it untouched.`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${filePath} is not a JSON object; Pixel Agents left it untouched.`);
  }
  if (parsed.hooks !== undefined && !isPlainObject(parsed.hooks)) {
    throw new Error(`${filePath}: "hooks" is not an object; Pixel Agents left it untouched.`);
  }
  if (isPlainObject(parsed.hooks)) {
    for (const [event, groups] of Object.entries(parsed.hooks)) {
      if (!Array.isArray(groups)) {
        throw new Error(
          `${filePath}: hooks.${event} is not a list; Pixel Agents left the file untouched.`,
        );
      }
    }
  }
  return parsed as HooksFile;
}

/**
 * Remove our handlers from every event. Returns the number removed. A group
 * that WE emptied is dropped, and so is an event key whose list WE emptied;
 * anything that was already empty stays as the user left it.
 */
export function removeOurHandlers(hooks: Record<string, unknown>): number {
  let removed = 0;
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    let touchedEvent = false;
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray((group as CodexMatcherGroup).hooks)) {
        kept.push(group); // not a shape we wrote: pass it through
        continue;
      }
      const handlers = (group as CodexMatcherGroup).hooks as unknown[];
      const others = handlers.filter((h) => !isOurCodexHandler(h));
      const ours = handlers.length - others.length;
      if (ours === 0) {
        kept.push(group);
        continue;
      }
      removed += ours;
      touchedEvent = true;
      if (others.length > 0) kept.push({ ...group, hooks: others });
    }
    if (touchedEvent) {
      if (kept.length === 0) delete hooks[event];
      else hooks[event] = kept;
    }
  }
  return removed;
}

/** True when every handler in the file is ours (nothing of the user's to back up). */
function holdsOnlyOurs(file: HooksFile): boolean {
  const keys = Object.keys(file);
  if (keys.some((k) => k !== 'hooks')) return false;
  if (!isPlainObject(file.hooks)) return keys.length === 0;
  for (const groups of Object.values(file.hooks)) {
    if (!Array.isArray(groups)) return false;
    for (const group of groups) {
      if (!isPlainObject(group)) return false;
      const handlers = (group as CodexMatcherGroup).hooks;
      if (!Array.isArray(handlers) || !handlers.every(isOurCodexHandler)) return false;
    }
  }
  return true;
}

function backupOnce(filePath: string): void {
  const backup = filePath + CODEX_HOOKS_BACKUP_SUFFIX;
  try {
    fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return; // already saved
    throw new Error(
      `Could not back up ${filePath} (${(err as Error).message}); Pixel Agents left it untouched.`,
    );
  }
}

function writeAtomic(filePath: string, data: HooksFile, existed: boolean): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let mode = CODEX_HOOKS_FRESH_FILE_MODE;
  if (existed) {
    try {
      mode = fs.statSync(filePath).mode & 0o777;
    } catch {
      /* keep the fresh-file default */
    }
  }
  const tmp = filePath + CODEX_HOOKS_TMP_SUFFIX;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.renameSync(tmp, filePath);
}

/** Add our handler to every event we listen to (idempotent: old ones first removed). */
export function installCodexHooks(filePath = codexHooksFilePath()): void {
  const current = readCodexHooksFile(filePath); // throws before any write
  const existed = current !== null;
  const file: HooksFile = current ?? {};
  if (existed && !holdsOnlyOurs(file)) backupOnce(filePath);

  const hooks: Record<string, unknown> = isPlainObject(file.hooks) ? { ...file.hooks } : {};
  removeOurHandlers(hooks);
  for (const event of CODEX_HOOK_EVENTS) {
    const groups = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : [];
    groups.push(makeCodexHookGroup(event));
    hooks[event] = groups;
  }
  writeAtomic(filePath, { ...file, hooks }, existed);
}

/** Remove our handlers; everything else is kept. No file = nothing to do. */
export function uninstallCodexHooks(filePath = codexHooksFilePath()): void {
  const current = readCodexHooksFile(filePath);
  if (current === null || !isPlainObject(current.hooks)) return;
  const hooks = { ...current.hooks };
  if (removeOurHandlers(hooks) === 0) return;
  writeAtomic(filePath, { ...current, hooks }, true);
}

/** True when ANY event holds a handler running our script. Unreadable = false. */
export function areCodexHooksInstalled(filePath = codexHooksFilePath()): boolean {
  let file: HooksFile | null;
  try {
    file = readCodexHooksFile(filePath);
  } catch {
    return false;
  }
  if (file === null || !isPlainObject(file.hooks)) return false;
  for (const groups of Object.values(file.hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isPlainObject(group)) continue;
      const handlers = (group as CodexMatcherGroup).hooks;
      if (Array.isArray(handlers) && handlers.some(isOurCodexHandler)) return true;
    }
  }
  return false;
}
