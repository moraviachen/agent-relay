import { DAEMON_PROTOCOL_VERSION, type JobDetail, type RelayEventV2, type StepView } from '@relay/protocol/v2';
import type { Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRelay } from '../src/app.js';
import { openDatabase } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';
import type { RelayStore } from '../src/store/RelayStore.js';

const TOKEN = 'test-token';
const auth = { authorization: `Bearer ${TOKEN}` };

let app: FastifyInstance;
let store: RelayStore;

function makeApp(devEndpoints = true): FastifyInstance {
  const db = openDatabase(':memory:');
  migrate(db);
  const relay = createRelay({ db, devToken: TOKEN, devEndpoints, sseHeartbeatMs: 50 });
  store = relay.store;
  // fetch() may open a spare connection it never uses; drop it so close() is quick.
  const sockets: Socket[] = [];
  relay.app.server.on('connection', (socket: Socket) => sockets.push(socket));
  relay.app.addHook('preClose', async () => sockets.forEach((socket) => socket.destroy()));
  return relay.app;
}

beforeEach(() => {
  app = makeApp();
});
afterEach(async () => {
  await app.close();
});

async function post(url: string, body?: unknown) {
  return app.inject({ method: 'POST', url, headers: auth, ...(body === undefined ? {} : { payload: body as object }) });
}

async function newJob(prompt = 'Build it', autopilot = true): Promise<JobDetail> {
  const project = (await post('/api/projects', { name: 'cats', path: '~/Projects/cats' })).json();
  const response = await post('/api/jobs', { projectId: project.id, prompt, autopilot });
  expect(response.statusCode).toBe(201);
  return response.json();
}

describe('relay API', () => {
  it('answers the health check without a token', async () => {
    const response = await app.inject({ method: 'GET', url: '/healthz' });
    expect(response.json()).toEqual({ ok: true, daemonProtocol: DAEMON_PROTOCOL_VERSION });
  });

  it('refuses /api without the right token', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/jobs' })).statusCode).toBe(401);
    const wrong = await app.inject({ method: 'GET', url: '/api/jobs', headers: { authorization: 'Bearer nope' } });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({ error: 'unauthorized' });
  });

  it('validates bodies and says what is wrong', async () => {
    const response = await post('/api/projects', { name: '', path: '/x' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'bad_request', message: expect.stringContaining('name') });
    expect((await post('/api/jobs', { projectId: 'not-a-ulid', prompt: 'x' })).statusCode).toBe(400);
  });

  it('creates, reads, lists and cancels jobs', async () => {
    const job = await newJob();
    expect(job).toMatchObject({ state: 'queued', steps: [{ kind: 'plan', state: 'queued' }] });

    const fetched = await app.inject({ method: 'GET', url: `/api/jobs/${job.id}`, headers: auth });
    expect(fetched.json().id).toBe(job.id);
    expect((await app.inject({ method: 'GET', url: '/api/jobs/01JF3Z8Q4W5X6Y7Z8A9B0C1D2E', headers: auth })).statusCode).toBe(404);

    const list = await app.inject({ method: 'GET', url: '/api/jobs?state=queued', headers: auth });
    expect(list.json().map((j: { id: string }) => j.id)).toEqual([job.id]);
    expect((await app.inject({ method: 'GET', url: '/api/jobs?state=bogus', headers: auth })).statusCode).toBe(400);

    const cancel = await post(`/api/jobs/${job.id}/cancel`);
    expect(cancel.json()).toMatchObject({ state: 'cancelled', steps: [{ state: 'cancelled' }] });
    const again = await post(`/api/jobs/${job.id}/cancel`);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: 'conflict', message: 'job is already cancelled' });
  });

  it('answers 404 for an unknown project', async () => {
    const response = await post('/api/jobs', { projectId: '01JF3Z8Q4W5X6Y7Z8A9B0C1D2E', prompt: 'x' });
    expect(response.statusCode).toBe(404);
  });

  it('lets you act as a daemon through the dev endpoints, with fencing', async () => {
    await newJob();
    const claim = await post('/api/dev/claim', {});
    const step: StepView = claim.json();
    expect(step).toMatchObject({ kind: 'plan', state: 'leased', attempt: 1, leaseDeviceId: 'dev' });

    expect((await post(`/api/dev/steps/${step.id}/start`, { attempt: 1 })).json()).toMatchObject({ state: 'running' });
    const stale = await post(`/api/dev/steps/${step.id}/succeed`, { attempt: 2, output: {} });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('stale_attempt');

    const done = await post(`/api/dev/steps/${step.id}/succeed`, { attempt: 1, output: { tasks: [{ title: 'One' }] } });
    expect(done.json()).toMatchObject({ state: 'implementing', steps: [{ state: 'succeeded' }, { kind: 'implement', state: 'queued' }] });

    expect((await post('/api/dev/expire')).json()).toEqual({ expired: 0 });
  });

  it('approves a plan or asks for changes', async () => {
    const job = await newJob('Build it', false);
    const step: StepView = (await post('/api/dev/claim', {})).json();
    await post(`/api/dev/steps/${step.id}/succeed`, { attempt: 1, output: { tasks: [{ title: 'One' }] } });
    expect((await post(`/api/jobs/${job.id}/plan/changes`, { feedback: '' })).statusCode).toBe(400);

    const again = await post(`/api/jobs/${job.id}/plan/changes`, { feedback: 'Two steps please' });
    expect(again.json()).toMatchObject({ state: 'queued' });
    const second: StepView = (await post('/api/dev/claim', {})).json();
    await post(`/api/dev/steps/${second.id}/succeed`, { attempt: 1, output: { tasks: [{ title: 'One' }, { title: 'Two' }] } });

    const approved = await post(`/api/jobs/${job.id}/plan/approve`, {});
    expect(approved.json()).toMatchObject({ state: 'implementing', plan: { tasks: [{ title: 'One' }, { title: 'Two' }] } });
    expect((await post(`/api/jobs/${job.id}/plan/approve`, {})).statusCode).toBe(409);
  });

  it('hides the dev endpoints unless enabled', async () => {
    await app.close();
    app = makeApp(false);
    expect((await post('/api/dev/claim', {})).statusCode).toBe(404);
  });
});

describe('event stream', () => {
  /** Reads SSE frames from a fetch response until `count` events have arrived. */
  async function readEvents(response: Response, count: number): Promise<RelayEventV2[]> {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const events: RelayEventV2[] = [];
    let buffer = '';
    while (events.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find((line) => line.startsWith('data: '));
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
    void reader.cancel();
    return events;
  }

  it('sends the backlog, then live events, and resumes after a disconnect', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    await newJob('first');

    const first = new AbortController();
    const stream = await fetch(`${address}/api/events?after=0`, { headers: auth, signal: first.signal });
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const reading = readEvents(stream, 4);
    await newJob('second'); // arrives live
    const events = await reading;
    first.abort();
    expect(events.map((e) => e.type)).toEqual(['job.upsert', 'step.upsert', 'job.upsert', 'step.upsert']);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);

    // Reconnect with Last-Event-ID: only what came after it.
    const resumed = await fetch(`${address}/api/events`, { headers: { ...auth, 'last-event-id': '2' } });
    const rest = await readEvents(resumed, 2);
    expect(rest.map((e) => e.seq)).toEqual([3, 4]);
    expect(rest[0]).toMatchObject({ type: 'job.upsert', actor: 'user', job: { prompt: 'second' } });
  });

  it('starts from the beginning without a cursor and rejects a bad one', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    await newJob();
    expect((await readEvents(await fetch(`${address}/api/events`, { headers: auth }), 2)).map((e) => e.seq)).toEqual([1, 2]);
    expect((await fetch(`${address}/api/events?after=-1`, { headers: auth })).status).toBe(400);
  });

  it('skips the backlog with after=now', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    await newJob('old');
    const stream = await fetch(`${address}/api/events?after=now`, { headers: auth });
    const reading = readEvents(stream, 2);
    await newJob('new');
    const events = await reading;
    expect(events.map((e) => e.seq)).toEqual([3, 4]);
    expect(events[0]).toMatchObject({ job: { prompt: 'new' } });
  });

  it('needs the token too', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/events' });
    expect(response.statusCode).toBe(401);
  });
});
