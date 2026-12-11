import type { PlanLimits, RelayEvent, SessionDetail, SessionSummary, TranscriptItem } from '@relay/protocol';

export interface Transcript {
  items: TranscriptItem[];
  /** item id -> position in `items` */
  index: Record<string, number>;
}

export interface RelayState {
  sessions: Record<string, SessionSummary>;
  /** Only sessions that have been opened are loaded. */
  transcripts: Record<string, Transcript>;
  /** Latest Claude plan limits, if known. */
  limits: PlanLimits | null;
  /** Bumped whenever daily usage totals change, so the Usage page knows to refetch. */
  usageVersion: number;
}

export type RelayAction =
  | { type: 'sessions.loaded'; sessions: SessionSummary[] }
  | { type: 'transcript.loaded'; detail: SessionDetail }
  | { type: 'limits.loaded'; limits: PlanLimits | null }
  | { type: 'event'; event: RelayEvent };

export const initialState: RelayState = { sessions: {}, transcripts: {}, limits: null, usageVersion: 0 };

/** Pure state transitions. All server events are idempotent upserts. */
export function relayReducer(state: RelayState, action: RelayAction): RelayState {
  switch (action.type) {
    case 'sessions.loaded':
      return { ...state, sessions: Object.fromEntries(action.sessions.map((s) => [s.id, s])) };

    case 'transcript.loaded': {
      const { session, items } = action.detail;
      return {
        ...state,
        sessions: { ...state.sessions, [session.id]: session },
        transcripts: { ...state.transcripts, [session.id]: buildTranscript(items) },
      };
    }

    case 'limits.loaded':
      return { ...state, limits: action.limits };

    case 'event':
      return applyEvent(state, action.event);
  }
}

function applyEvent(state: RelayState, event: RelayEvent): RelayState {
  switch (event.type) {
    case 'session.upsert':
      return { ...state, sessions: { ...state.sessions, [event.session.id]: event.session } };

    case 'session.removed': {
      const { [event.sessionId]: _session, ...sessions } = state.sessions;
      const { [event.sessionId]: _transcript, ...transcripts } = state.transcripts;
      return { ...state, sessions, transcripts };
    }

    case 'usage.changed':
      return { ...state, usageVersion: state.usageVersion + 1 };

    case 'limits.changed':
      return { ...state, limits: event.limits };

    case 'item.upsert': {
      const transcript = state.transcripts[event.sessionId];
      if (!transcript) return state; // Not open; it will be fetched when opened.
      return {
        ...state,
        transcripts: { ...state.transcripts, [event.sessionId]: upsertItem(transcript, event.item) },
      };
    }
  }
}

function buildTranscript(items: TranscriptItem[]): Transcript {
  return { items, index: Object.fromEntries(items.map((item, i) => [item.id, i])) };
}

function upsertItem(transcript: Transcript, item: TranscriptItem): Transcript {
  const position = transcript.index[item.id];
  if (position === undefined) {
    return {
      items: [...transcript.items, item],
      index: { ...transcript.index, [item.id]: transcript.items.length },
    };
  }
  const items = transcript.items.slice();
  items[position] = item;
  return { items, index: transcript.index };
}

/**
 * Newest activity first, with each orchestrator's workers listed right after it
 * (oldest worker first). Workers whose parent is gone are shown as top-level.
 */
export function sortedSessions(state: RelayState): SessionSummary[] {
  const all = Object.values(state.sessions);
  const childrenOf = new Map<string, SessionSummary[]>();
  for (const session of all) {
    if (session.parentId && state.sessions[session.parentId]) {
      const siblings = childrenOf.get(session.parentId) ?? [];
      siblings.push(session);
      childrenOf.set(session.parentId, siblings);
    }
  }
  const roots = all.filter((s) => !s.parentId || !state.sessions[s.parentId]);
  // A parent counts as active when any of its workers is.
  const activity = (s: SessionSummary) =>
    [s, ...(childrenOf.get(s.id) ?? [])].reduce((max, x) => (x.updatedAt > max ? x.updatedAt : max), s.updatedAt);
  roots.sort((a, b) => activity(b).localeCompare(activity(a)));
  return roots.flatMap((root) => [
    root,
    ...(childrenOf.get(root.id) ?? []).sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  ]);
}

export interface UsageBreakdown {
  /** Tokens used by API (Claude) sessions. */
  remote: number;
  /** Tokens used by local-model sessions. */
  local: number;
  /** Estimated API-equivalent cost of the Claude part. */
  costUsd: number;
}

/** Tokens for a session plus all of its workers, split by where they ran. */
export function usageWithWorkers(state: RelayState, sessionId: string): UsageBreakdown {
  const total: UsageBreakdown = { remote: 0, local: 0, costUsd: 0 };
  for (const session of Object.values(state.sessions)) {
    if (session.id !== sessionId && session.parentId !== sessionId) continue;
    const tokens = session.usage.inputTokens + session.usage.outputTokens;
    if (session.backendIsLocal) total.local += tokens;
    else {
      total.remote += tokens;
      total.costUsd += session.usage.costUsd ?? 0;
    }
  }
  return total;
}
