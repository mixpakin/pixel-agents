/**
 * The hook script Codex runs for each installed event (bundled to
 * dist/hooks/codex-hook.js, installed at ~/.pixel-agents/hooks/codex-hook.js).
 * Reads the event JSON from stdin and POSTs it to every live Pixel Agents
 * server at /api/hooks/codex. Always exits 0 and prints nothing, so it can
 * never block or change what Codex does.
 */

import { HOOK_API_PREFIX } from '../../../../constants.js';
import { liveServers, postToServer } from '../../claude/hooks/serverRegistry.js';

/** Per-server POST timeout. */
const HOOK_POST_TIMEOUT_MS = 2000;

const noDebug = (): void => {};

async function main(): Promise<void> {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(input);
  } catch {
    return;
  }

  const eventName = (data.hook_event_name as string | undefined) ?? '?';
  const sid = (data.session_id as string | undefined)?.slice(0, 8) ?? '?';
  const label = `event=${eventName} sid=${sid}`;
  const servers = liveServers(noDebug, label);
  if (servers === null) return;

  const body = JSON.stringify(data);
  await Promise.all(
    servers.map((server) =>
      postToServer(server, {
        path: `${HOOK_API_PREFIX}/codex`,
        body,
        label,
        debug: noDebug,
        timeoutMs: HOOK_POST_TIMEOUT_MS,
      }),
    ),
  );
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
