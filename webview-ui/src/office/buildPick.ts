/**
 * AI Office: picking in the office while HQ's "Bygg kontoret" is open. The server
 * says which pick the open tool wants (an area, a thing, or where the chosen thing
 * goes) and what is picked; the canvas draws it and turns clicks into picks.
 */

import { serverToken } from '../transport/serverToken.js';

export type PickMode = 'area' | 'thing' | 'move' | null;

export interface PickRect {
  col: number;
  row: number;
  w: number;
  h: number;
}

export const buildPick = {
  mode: null as PickMode,
  area: null as PickRect | null,
  uid: null as string | null,
  /** The area being dragged (drawn before it is sent). */
  dragging: null as PickRect | null,
};

/** Send a pick to the server (an area, a thing, or where the chosen thing goes). */
export function sendPick(pick: { area?: PickRect | null; uid?: string; move?: { col: number; row: number } }): void {
  if (serverToken === null) return;
  // Shown at once; the server's answer comes back on the next poll.
  if (pick.area !== undefined) {
    buildPick.area = pick.area;
    if (pick.area) buildPick.uid = null;
  }
  if (pick.uid !== undefined) {
    buildPick.uid = pick.uid;
    buildPick.area = null;
  }
  void fetch(`/api/aioffice/build/pick?token=${encodeURIComponent(serverToken)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(pick),
  }).catch(() => {
    /* the server is away: the pick is lost */
  });
}

export function rectBetween(a: { col: number; row: number }, b: { col: number; row: number }): PickRect {
  return {
    col: Math.min(a.col, b.col),
    row: Math.min(a.row, b.row),
    w: Math.abs(a.col - b.col) + 1,
    h: Math.abs(a.row - b.row) + 1,
  };
}
