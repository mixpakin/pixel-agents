import { useEffect, useState } from 'react';

import { serverToken } from '../transport/serverToken.js';

/** AI Office HQ (group chat, conference room, board, staff) docked on the
 *  office's right side, where the terminal panel sits. Any part of the UI
 *  opens it with openHq(tab); the same tab again closes it. */
const HQ_OPEN_EVENT = 'aioffice-hq';

export type HqTab = 'chat' | 'meet' | 'board' | 'staff';

export function openHq(tab: HqTab): void {
  window.dispatchEvent(new CustomEvent<HqTab>(HQ_OPEN_EVENT, { detail: tab }));
}

function hqUrl(token: string, tab: HqTab, embed: boolean): string {
  return `/whiteboard.html?token=${encodeURIComponent(token)}${embed ? '&embed=1' : ''}#${tab}`;
}

export function HqPanel() {
  const [tab, setTab] = useState<HqTab | null>(null);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const next = (e as CustomEvent<HqTab>).detail;
      setTab((current) => (current === next ? null : next));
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
