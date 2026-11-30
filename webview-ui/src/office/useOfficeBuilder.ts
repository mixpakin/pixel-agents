/**
 * AI Office: Freebuff builds the office. While a build runs the server names
 * the piece being built (/api/aioffice/build/state); the office walks
 * Freebuff's character there and has it work on the spot.
 */

import { useEffect } from 'react';

import { AI_OFFICE_BUILD_POLL_MS } from '../constants.js';
import { serverToken } from '../transport/serverToken.js';
import { buildPick, type PickMode, type PickRect } from './buildPick.js';
import type { OfficeState } from './engine/officeState.js';
import { aiOfficeLabels } from './useOfficeUsage.js';

interface BuildState {
  agentId: number | null;
  target: { col: number; row: number } | null;
  pickMode?: PickMode;
  pick?: { area: PickRect | null; uid: string | null };
}

export function useOfficeBuilder(getOfficeState: () => OfficeState): void {
  useEffect(() => {
    if (!aiOfficeLabels || serverToken === null) return;
    const url = `/api/aioffice/build/state?token=${encodeURIComponent(serverToken)}`;
    let stopped = false;
    let building = false;
    const load = async () => {
      try {
        const res = await fetch(url);
        if (!res.ok || stopped) return;
        const s = (await res.json()) as BuildState;
        buildPick.mode = s.pickMode ?? null;
        if (!buildPick.dragging && s.pick) {
          buildPick.area = s.pick.area;
          buildPick.uid = s.pick.uid;
        }
        // Quiet between builds: only tell the office when something changes.
        if (!s.target && !building) return;
        building = !!s.target;
        getOfficeState().setBuildTarget(s.agentId, s.target);
      } catch {
        /* the server is away: Freebuff keeps doing what he did */
      }
    };
    const timer = setInterval(() => void load(), AI_OFFICE_BUILD_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [getOfficeState]);
}
