/** "Was this you?" notices: sign-ins and jobs from other browsers, until you say it was. */
import type { SecurityNotices } from './api';

export interface Notice {
  key: string;
  at: number;
  text: string;
  /** A job started elsewhere matters more than a sign-in. */
  kind: 'job' | 'signin';
}

const KEY = 'relay.v2.dismissedNotices';

export function noticesToShow(notices: SecurityNotices, dismissed: Set<string>): Notice[] {
  const all: Notice[] = [
    ...notices.signIns.map((s) => ({ kind: 'signin' as const, key: `signin:${s.sessionId}`, at: s.at, text: `New sign-in: ${s.browser}.` })),
    ...notices.jobs.map((j) => ({ kind: 'job' as const, key: `job:${j.jobId}`, at: j.at, text: `A job was started from ${j.browser}: “${j.prompt}”` })),
  ];
  // Jobs first (they're what can touch your machine), then newest first.
  return all.filter((n) => !dismissed.has(n.key)).sort((a, b) => (a.kind === b.kind ? b.at - a.at : a.kind === 'job' ? -1 : 1));
}

export const dismissedNotices = {
  load(): Set<string> {
    try {
      return new Set(JSON.parse(localStorage.getItem(KEY) ?? '[]') as string[]);
    } catch {
      return new Set();
    }
  },
  add(keys: string[]): Set<string> {
    const set = dismissedNotices.load();
    for (const key of keys) set.add(key);
    try {
      // Keep the list short: notices only cover the last 7 days anyway.
      localStorage.setItem(KEY, JSON.stringify([...set].slice(-200)));
    } catch {
      // private mode: the notice comes back next time, which is the safe side
    }
    return set;
  },
};
