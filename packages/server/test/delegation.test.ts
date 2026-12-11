import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import type { DelegationItem, SessionDetail } from '@relay/protocol';
import { BackendRegistry } from '../src/backends/registry.js';
import { MockBackend } from '../src/backends/mock/MockBackend.js';
import type { AgentBackend } from '../src/backends/types.js';
import { DelegationService } from '../src/delegation/DelegationService.js';
import { EventHub } from '../src/events/EventHub.js';
import { buildApp } from '../src/http/app.js';
import { SessionManager } from '../src/sessions/SessionManager.js';
import { MemorySessionStore } from '../src/sessions/SessionStore.js';

/** An orchestrator that does nothing by itself; the test drives its MCP tools directly. */
const orchestrator: AgentBackend = {
  id: 'orch',
  label: 'Orchestrator',
  description: 'test',
  isLocal: false,
  supportsDelegation: true,
  checkAvailability: async () => ({ available: true }),
  start: (_options, emit) => {
    setTimeout(() => emit({ type: 'ready' }), 10);
    return {
      send: () => setTimeout(() => emit({ type: 'turn.finished', ok: true }), 10),
      decide: () => undefined,
      interrupt: () => undefined,
      stop: async () => undefined,
    };
  },
};

const token = 't';
const auth = { authorization: `Bearer ${token}` };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup() {
  const workdir = mkdtempSync(`${tmpdir()}/relay-`);
  const hub = new EventHub();
  const backends = new BackendRegistry([orchestrator, new MockBackend()], { orchestrator: 'orch', worker: 'mock' });
  const sessions = new SessionManager(backends, new MemorySessionStore(), hub, { defaultWorkdir: workdir, allowed: [workdir] });
  const delegation = new DelegationService(sessions, backends, { baseUrl: () => 'http://test', waitSeconds: 0.3 });
  sessions.attachDelegation(delegation);
  const app = await buildApp({ token, sessions, backends, hub, delegation, serverInfo: { defaultWorkdir: workdir, allowedWorkdirs: [workdir] } });
  return { app, sessions, delegation };
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe('delegation', () => {
  it('advertises the worker on orchestrator backends only', async () => {
    const { app } = await setup();
    cleanup = () => app.close();
    const list = (await app.inject({ url: '/api/backends', headers: auth })).json<Array<{ id: string; delegationWorker?: { id: string } }>>();
    expect(list.find((b) => b.id === 'orch')?.delegationWorker?.id).toBe('mock');
    expect(list.find((b) => b.id === 'mock')?.delegationWorker).toBeUndefined();
  });

  it('rejects delegate:true for a backend without a worker', async () => {
    const { app } = await setup();
    cleanup = () => app.close();
    const res = await app.inject({ method: 'POST', url: '/api/sessions', headers: auth, payload: { backend: 'mock', delegate: true } });
    expect(res.statusCode).toBe(400);
  });

  it('runs a worker through the MCP tools and records it on the parent', async () => {
    const { app, sessions, delegation } = await setup();
    cleanup = async () => {
      await sessions.shutdown();
      await app.close();
    };

    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: auth, payload: { backend: 'orch', delegate: true } });
    const parentId = created.json<SessionDetail>().session.id;
    expect(created.json<SessionDetail>().session.delegateTo).toBe('mock');

    const access = delegation.accessFor(sessions.get(parentId))!;
    expect(access.mcpUrl).toBe(`http://test/mcp/${parentId}`);
    const mcp = (body: object, authorization = `Bearer ${access.secret}`) =>
      app.inject({ method: 'POST', url: `/mcp/${parentId}`, headers: { authorization }, payload: body });

    // The main relay token is not accepted on the MCP endpoint, and vice versa.
    expect((await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, `Bearer ${token}`)).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/sessions', headers: { authorization: `Bearer ${access.secret}` } })).statusCode).toBe(401);

    const init = (await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    expect(init.result.protocolVersion).toBe('2025-06-18');
    expect((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).statusCode).toBe(202);
    const tools = (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    expect(tools.result.tools.map((t: { name: string }) => t.name)).toEqual(['delegate_to_local', 'check_worker', 'cancel_worker']);

    // First call returns "still running" (wait is 0.3s; the mock takes longer).
    const first = (await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'delegate_to_local', arguments: { task: 'Write notes.md with a heading' } } })).json();
    const firstText: string = first.result.content[0].text;
    expect(firstText).toContain('still working');
    const workerId = /worker_id="([^"]+)"/.exec(firstText)![1]!;

    let card = sessions.get(parentId).findItem(`delegation-${workerId}`) as DelegationItem;
    expect(card.status).toBe('running');
    expect(sessions.get(workerId).getSummary().parentId).toBe(parentId);

    let result = '';
    for (let i = 0; i < 10 && !result.includes('finished'); i++) {
      const check = (await mcp({ jsonrpc: '2.0', id: 10 + i, method: 'tools/call', params: { name: 'check_worker', arguments: { worker_id: workerId } } })).json();
      result = check.result.content[0].text;
    }
    expect(result).toContain(`Worker ${workerId} finished (round 1)`);
    expect(result).toContain('notes.md (Write)');
    expect(result).toContain('Created `notes.md`');

    card = sessions.get(parentId).findItem(`delegation-${workerId}`) as DelegationItem;
    expect(card).toMatchObject({ status: 'done', round: 1, filesChanged: ['notes.md'] });
    expect(sessions.get(workerId).getSummary().usage.inputTokens).toBeGreaterThan(0);

    // Feedback round reuses the same worker and card.
    const rework = (await mcp({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'delegate_to_local', arguments: { task: 'Also write a second line', worker_id: workerId } } })).json();
    expect(rework.result.isError).toBe(false);
    await wait(1500);
    card = sessions.get(parentId).findItem(`delegation-${workerId}`) as DelegationItem;
    expect(card).toMatchObject({ status: 'done', round: 2 });

    // Removing the orchestrator removes its workers.
    await app.inject({ method: 'DELETE', url: `/api/sessions/${parentId}`, headers: auth });
    expect(sessions.find(workerId)).toBeUndefined();
  });

  it("won't let a session use another session's worker", async () => {
    const { app, sessions, delegation } = await setup();
    cleanup = async () => {
      await sessions.shutdown();
      await app.close();
    };
    const a = await sessions.create({ backend: 'orch', delegate: true });
    const b = await sessions.create({ backend: 'orch', delegate: true });
    const started = await delegation.delegate(a.id, 'write something');
    const workerId = /worker_id="([^"]+)"/.exec(started.text)![1]!;
    await expect(delegation.check(b.id, workerId)).rejects.toThrow(/another session/);
  });
});
