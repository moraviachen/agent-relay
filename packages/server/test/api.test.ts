import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import type { RelayEnvelope, SessionDetail } from '@relay/protocol';
import { BackendRegistry } from '../src/backends/registry.js';
import { MockBackend } from '../src/backends/mock/MockBackend.js';
import { EventHub } from '../src/events/EventHub.js';
import { buildApp } from '../src/http/app.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import { MemorySessionStore } from '../src/sessions/SessionStore.js';

const token = 'test-token';
const auth = { authorization: `Bearer ${token}` };

async function setup() {
  const workdir = mkdtempSync(`${tmpdir()}/relay-`);
  const hub = new EventHub();
  const backends = new BackendRegistry([new MockBackend()]);
  const sessions = new SessionManager(backends, new MemorySessionStore(), hub, {
    defaultWorkdir: workdir,
    allowed: [workdir],
  });
  const app = await buildApp({
    token,
    sessions,
    backends,
    hub,
    serverInfo: { defaultWorkdir: workdir, allowedWorkdirs: [workdir] },
  });
  const events: RelayEnvelope[] = [];
  hub.subscribe((event) => events.push(event));
  return { app, sessions, events };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe('HTTP API', () => {
  it('rejects requests without the token', async () => {
    const { app } = await setup();
    cleanup = () => app.close();
    expect((await app.inject({ url: '/api/sessions' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/sessions', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/health' })).statusCode).toBe(200);
  });

  it('refuses workdirs outside the allowed roots', async () => {
    const { app } = await setup();
    cleanup = () => app.close();
    const res = await app.inject({ method: 'POST', url: '/api/sessions', headers: auth, payload: { backend: 'mock', workdir: '/' } });
    expect(res.statusCode).toBe(403);
  });

  it('runs a turn with an approval round-trip', async () => {
    const { app, sessions, events } = await setup();
    cleanup = async () => {
      await sessions.shutdown();
      await app.close();
    };

    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: auth,
      payload: { backend: 'mock', prompt: 'please run the tests' },
    });
    expect(created.statusCode).toBe(201);
    const { session } = created.json<SessionDetail>();
    expect(session.title).toBe('please run the tests');

    await wait(700);
    let detail = (await app.inject({ url: `/api/sessions/${session.id}`, headers: auth })).json<SessionDetail>();
    const approval = detail.items.find((item) => item.kind === 'approval');
    expect(approval?.kind === 'approval' && approval.status).toBe('pending');
    expect(detail.session.status).toBe('awaiting_input');

    const decided = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/approvals/${approval!.id}`,
      headers: auth,
      payload: { decision: 'allow' },
    });
    expect(decided.statusCode).toBe(200);

    // A second decision on the same approval is a conflict, never a replay.
    const again = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/approvals/${approval!.id}`,
      headers: auth,
      payload: { decision: 'allow' },
    });
    expect(again.statusCode).toBe(409);

    await wait(2500);
    detail = (await app.inject({ url: `/api/sessions/${session.id}`, headers: auth })).json<SessionDetail>();
    expect(detail.session.status).toBe('idle');
    const tool = detail.items.find((item) => item.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.status).toBe('ok');
    const reply = detail.items.filter((item) => item.kind === 'assistant').at(-1);
    expect(reply?.kind === 'assistant' && reply.text).toContain('12 tests passed');

    // Events were broadcast with increasing sequence numbers.
    expect(events.length).toBeGreaterThan(5);
    expect(events.every((event, i) => i === 0 || event.seq > events[i - 1]!.seq)).toBe(true);
  });
});
