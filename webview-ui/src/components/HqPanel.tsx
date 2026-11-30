import { useEffect, useState } from 'react';

import { serverToken } from '../transport/serverToken.js';

/** AI Office HQ (group chat, conference room, board, staff) docked on the
 *  office's right side, where the terminal panel sits. Any part of the UI
 *  opens it with openHq(tab); the same tab again closes it. */
const HQ_OPEN_EVENT = 'aioffice-hq';

/** `dm-<agentId>`: the private chat with that office agent (a chat AI). */
export type HqTab =
  | 'chat'
  | 'project'
  | 'meet'
  | 'board'
  | 'staff'
  | `dm-${number}`
  | `project=${string}`
  | 'build';

interface HqOpen {
  tab: HqTab;
  /** Pressing the same button again closes HQ; showing it from elsewhere doesn't. */
  toggle: boolean;
}

export function openHq(tab: HqTab, toggle = true): void {
  window.dispatchEvent(new CustomEvent<HqOpen>(HQ_OPEN_EVENT, { detail: { tab, toggle } }));
}

function hqUrl(token: string, tab: HqTab, embed: boolean): string {
  return `/whiteboard.html?token=${encodeURIComponent(token)}${embed ? '&embed=1' : ''}#${tab}`;
}

export function HqPanel() {
  const [tab, setTab] = useState<HqTab | null>(null);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const { tab: next, toggle } = (e as CustomEvent<HqOpen>).detail;
      setTab((current) => (toggle && current === next ? null : next));
    };
    window.addEventListener(HQ_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(HQ_OPEN_EVENT, onOpen);
  }, []);

  if (tab === null || serverToken === null) return null;
  const token = serverToken;
  return (
    <div
      className="fixed top-0 right-0 bottom-0 flex flex-col bg-bg border-l-2 border-border"
      style={{ width: 'min(560px, 100vw)', zIndex: 60 }}
    >
      <div className="flex items-center justify-between gap-8 px-8 py-4 border-b-2 border-border">
        <span>AI Office HQ</span>
        <div className="flex gap-4">
          <button
            type="button"
            className="px-8 py-2 border-2 border-border bg-btn-bg rounded-none cursor-pointer"
            onClick={() => window.open(hqUrl(token, tab, false), 'ai-office-whiteboard')}
            title="Öppna HQ i en egen flik"
          >
            Egen flik
          </button>
          <button
            type="button"
            className="px-8 py-2 border-2 border-border bg-btn-bg rounded-none cursor-pointer"
            onClick={() => setTab(null)}
            aria-label="Stäng HQ"
          >
            ✕
          </button>
        </div>
      </div>
      <iframe
        title="AI Office HQ"
        src={hqUrl(token, tab, true)}
        className="flex-1 w-full"
        style={{ border: 0 }}
      />
    </div>
  );
}
