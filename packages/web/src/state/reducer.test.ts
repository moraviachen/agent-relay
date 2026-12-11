import { describe, expect, it } from 'vitest';
import type { SessionSummary, TranscriptItem } from '@relay/protocol';
import { readSse } from '../api/eventStream';
import { initialState, relayReducer, sortedSessions, usageWithWorkers } from './reducer';

const session: SessionSummary = {
  id: 's1',
  title: 'Test',
  backend: 'mock',
  backendLabel: 'Mock',
  backendIsLocal: false,
  usage: { inputTokens: 0, outputTokens: 0 },
  autoAllow: [],
  workdir: '/tmp',
  status: 'idle',
  pendingApprovals: 0,
  preview: '',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};
const item = (text: string): TranscriptItem => ({ kind: 'assistant', id: 'a1', at: '', text, streaming: true });

describe('relayReducer', () => {
  it('ignores items for transcripts that are not loaded', () => {
    const state = relayReducer(initialState, { type: 'event', event: { type: 'item.upsert', sessionId: 's1', item: item('x') } });
    expect(state).toBe(initialState);
  });

  it('upserts items in place', () => {
    let state = relayReducer(initialState, { type: 'transcript.loaded', detail: { session, items: [] } });
    state = relayReducer(state, { type: 'event', event: { type: 'item.upsert', sessionId: 's1', item: item('Hel') } });
    state = relayReducer(state, { type: 'event', event: { type: 'item.upsert', sessionId: 's1', item: item('Hello') } });
    expect(state.transcripts.s1?.items).toHaveLength(1);
    expect(state.transcripts.s1?.items[0]).toMatchObject({ text: 'Hello' });
  });

  it('removes sessions and their transcripts', () => {
    let state = relayReducer(initialState, { type: 'transcript.loaded', detail: { session, items: [] } });
    state = relayReducer(state, { type: 'event', event: { type: 'session.removed', sessionId: 's1' } });
    expect(state.sessions).toEqual({});
    expect(state.transcripts).toEqual({});
  });
});

describe('readSse', () => {
  it('parses events split across chunks and skips comments', async () => {
    const chunks = [': ping\n\nid: 1\nda', 'ta: {"a":1}\n\n', 'data: {"b":2}\n\n'];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const seen: string[] = [];
    await readSse(body, (data) => seen.push(data));
    expect(seen).toEqual(['{"a":1}', '{"b":2}']);
  });
});

describe('sortedSessions + usage', () => {
  const at = (m: number) => `2026-01-01T00:${String(m).padStart(2, '0')}:00Z`;
  const make = (id: string, minute: number, extra: Partial<SessionSummary> = {}): SessionSummary => ({
    ...session, id, createdAt: at(minute), updatedAt: at(minute), ...extra,
  });

  it('puts workers right after their parent and ranks parents by their newest worker', () => {
    const state = relayReducer(initialState, {
      type: 'sessions.loaded',
      sessions: [
        make('old', 1),
        make('newer', 5),
        make('w2', 3, { parentId: 'old', updatedAt: at(9) }),
        make('w1', 2, { parentId: 'old' }),
        make('orphan', 4, { parentId: 'gone' }),
      ],
    });
    expect(sortedSessions(state).map((s) => s.id)).toEqual(['old', 'w1', 'w2', 'newer', 'orphan']);
  });

  it('splits tokens between Claude and local workers', () => {
    const state = relayReducer(initialState, {
      type: 'sessions.loaded',
      sessions: [
        make('p', 1, { usage: { inputTokens: 900, outputTokens: 100 } }),
        make('w', 2, { parentId: 'p', backendIsLocal: true, usage: { inputTokens: 2500, outputTokens: 500 } }),
        make('other', 3, { usage: { inputTokens: 5, outputTokens: 5 } }),
      ],
    });
    expect(usageWithWorkers(state, 'p')).toEqual({ remote: 1000, local: 3000, costUsd: 0 });
  });
});
