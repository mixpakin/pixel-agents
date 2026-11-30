/**
 * AI Office: what each agent has left of its usage (its HP bar over the
 * head), polled from the server's /api/aioffice/usage. Standalone browser
 * only: it needs the server token; elsewhere it stays empty.
 */

import { useEffect, useState } from 'react';

import { isBrowserRuntime } from '../runtime.js';
import { serverToken } from '../transport/serverToken.js';

export interface AgentUsage {
  /** Share left, 0-1. */
  left: number;
  label: string;
}

const POLL_MS = 5000;

/** True where the office draws AI Office labels (name + HP bar). */
export const aiOfficeLabels = isBrowserRuntime && serverToken !== null;

export function useOfficeUsage(): Record<number, AgentUsage> {
  const [usage, setUsage] = useState<Record<number, AgentUsage>>({});
  useEffect(() => {
    if (!aiOfficeLabels || serverToken === null) return;
    const url = `/api/aioffice/usage?token=${encodeURIComponent(serverToken)}`;
    let stopped = false;
    const load = async () => {
      try {
        const res = await fetch(url);
        if (res.ok && !stopped) setUsage((await res.json()) as Record<number, AgentUsage>);
      } catch {
        /* the server is away: keep the last bars */
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);
  return usage;
}
