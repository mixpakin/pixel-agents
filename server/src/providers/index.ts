/**
 * Provider registry: re-exports all bundled providers.
 *
 * Adding a new CLI provider:
 *   1. Create `server/src/providers/hook/<cli>/<cli>.ts` implementing HookProvider.
 *      (File-based and stream-based provider types will land when the first such
 *       provider ships.)
 *   2. Add an export line below.
 *
 * The adapter (VS Code extension, standalone CLI, etc.) imports from here rather
 * than reaching into each provider directory directly.
 */

import type { HookProvider } from '../../../core/src/provider.js';
import { claudeProvider } from './hook/claude/claude.js';
import { copyHookScript } from './hook/claude/claudeHookInstaller.js';
import { codexProvider } from './hook/codex/codex.js';
import { copyCodexHookScript } from './hook/codex/codexHookInstaller.js';

export { claudeProvider, codexProvider };
export { copyCodexHookScript, copyHookScript };

/** Every bundled hook provider, in registration order. The consent gate loops
 *  over this at the webviewReady handshake (one ask per provider that needs
 *  one) and `hooksConsentResponse` resolves its provider id against it. */
export const hookProviders: readonly HookProvider[] = [claudeProvider, codexProvider];

/** Resolve a wire-supplied provider id, or undefined for an unknown one —
 *  the caller writes nothing on undefined (fail-closed, like a junk choice). */
export function hookProviderById(id: unknown): HookProvider | undefined {
  return typeof id === 'string' ? hookProviders.find((p) => p.id === id) : undefined;
}

/** Copy the bundled hook script a provider's hook entries run, from the
 *  package (`<root>/dist/hooks/`) to ~/.pixel-agents/hooks/. Always BEFORE the
 *  entries are written: an entry pointing at a missing script spawns a dead
 *  `node` for every event. True when copied; true as well for a provider that
 *  ships no script of ours. */
export function copyProviderHookScript(providerId: string, packageRoot: string): boolean {
  if (providerId === claudeProvider.id) return copyHookScript(packageRoot);
  if (providerId === codexProvider.id) return copyCodexHookScript(packageRoot);
  return true;
}
