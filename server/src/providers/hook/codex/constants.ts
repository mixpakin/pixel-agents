/**
 * Codex-specific constants (OpenAI Codex CLI). Kept beside the Codex provider,
 * like the Claude provider's own constants.ts, so nothing outside this folder
 * learns Codex specifics.
 */

/** Output filename after esbuild compiles codex-hook.ts to CJS. */
export const CODEX_HOOK_SCRIPT_NAME = 'codex-hook.js';

/** Environment variable that moves Codex's home (default ~/.codex). */
export const CODEX_HOME_ENV = 'CODEX_HOME';

/** Codex's home folder name under the user's home, when CODEX_HOME is unset. */
export const CODEX_HOME_DIR_NAME = '.codex';

/** The user-level hooks file Codex reads (hooks.json, beside config.toml). */
export const CODEX_HOOKS_FILE_NAME = 'hooks.json';

/** Suffix of the one-time backup of hooks.json taken before our first write. */
export const CODEX_HOOKS_BACKUP_SUFFIX = '.pixel-agents.backup';

/** Suffix of the temp file used for the atomic write + rename. */
export const CODEX_HOOKS_TMP_SUFFIX = '.pixel-agents-tmp';

/** Mode for a hooks.json we create ourselves. */
export const CODEX_HOOKS_FRESH_FILE_MODE = 0o600;

/** Timeout (seconds) Codex gives our hook command. The script itself gives up
 *  on each server after 2 s, so this is only a ceiling. */
export const CODEX_HOOK_TIMEOUT_S = 5;

/** SessionEnd hooks are capped at 3 s by Codex. */
export const CODEX_SESSION_END_TIMEOUT_S = 3;

/** Hook events we install in hooks.json. This is the whole data-collection
 *  surface: Codex POSTs each payload to the local server, so an event we do
 *  not act on is scope we should not ask for. UserPromptSubmit is left out
 *  (it would forward the prompt text only to be dropped), and so are the
 *  sub-agent events: the office does not draw Codex sub-agents yet. */
export const CODEX_HOOK_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'PreToolUse',
  'PostToolUse',
  'PermissionRequest',
  'Stop',
] as const;

/** Codex's file-edit tool; matchers may say Edit/Write, payloads say this. */
export const CODEX_APPLY_PATCH_TOOL = 'apply_patch';

/** Codex's agent-spawning tool (also matched as `Agent`). */
export const CODEX_SPAWN_AGENT_TOOL = 'spawn_agent';
