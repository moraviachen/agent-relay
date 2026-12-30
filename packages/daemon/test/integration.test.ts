import { CLOSE, ulid } from '@relay/protocol/v2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Identity as DaemonConfig } from '../src/config.js';
import type { Daemon } from '../src/Daemon.js';
import { generateDeviceKey } from '../src/keys.js';
import { pairDevice } from '../src/pair.js';
import { RateLimitedError } from '../src/converse.js';
import { FakeRunner, fakeOutput } from '../src/runners/fake.js';
import { ControlledRunner, newJob, pair, rawDaemon, startDaemon, startRelay, TIMING, waitFor, type TestRelay } from './helpers.js';

let relay: TestRelay;
let config: DaemonConfig;
const daemons: Daemon[] = [];
const run = (...args: Parameters<typeof startDaemon>) => {
  const daemon = startDaemon(...args);
  daemons.push(daemon);
  return daemon;
};

beforeEach(async () => {
  relay = await startRelay();
  config = await pair(relay);
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) daemon.stop();
  await relay.close();
});

const job = (id: string) => relay.store.getJob(id)!;

describe('daemon and relay', () => {
  it('runs a job to done', async () => {
    const { id } = newJob(relay);
    run(config, new FakeRunner(5));
    const done = await waitFor(() => job(id).state === 'done' && job(id), 'the job to finish');
    expect(done.steps.map((s) => [s.kind, s.state, s.attempt])).toEqual([
      ['plan', 'succeeded', 1],
      ['implement', 'succeeded', 1],
      ['implement', 'succeeded', 1],
      ['review', 'succeeded', 1],
    ]);
    expect(done.steps.every((s) => s.leaseDeviceId === null)).toBe(true);
  });

  it('hands out the work of a daemon that died mid-step, and rejects its late result', async () => {
    const { id } = newJob(relay);
    const stuck = new ControlledRunner(); // never finishes
    const first = run(config, stuck);
    const plan = await waitFor(() => job(id).steps[0]?.state === 'running' && job(id).steps[0], 'the plan step to run');
    expect(plan.attempt).toBe(1);

    first.kill(); // crash: no result, no reconnect
    await waitFor(() => job(id).steps[0]?.state === 'queued', 'the lease to expire', TIMING.leaseMs * 5);
    expect(job(id).steps[0]!.error).toBe('lease expired');

    run(config, new FakeRunner(5)); // the Mac comes back
    await waitFor(() => job(id).state === 'done', 'the job to finish');
    expect(job(id).steps[0]).toMatchObject({ kind: 'plan', attempt: 2, state: 'succeeded' });

    // The crashed process's result finally arrives: refused, and nothing changes.
    const before = relay.store.eventsAfter(0).length;
    const late = await rawDaemon(relay, config);
    await late.next('welcome');
    const id1 = late.send('step_result', { stepId: plan.id, attempt: 1, outcome: 'succeeded', output: fakeOutput(stuck.calls[0]!) });
    const ack = await late.next('ack');
    expect(ack.payload).toMatchObject({ of: id1, ok: false, code: 'stale_attempt' });
    expect(relay.store.eventsAfter(0)).toHaveLength(before);
    expect(job(id).state).toBe('done');
    late.close();
  });

  it('keeps going through a dropped connection without redoing work', async () => {
    const { id } = newJob(relay);
    const runner = new ControlledRunner((step) => step.kind !== 'plan');
    const daemon = run(config, runner, { minBackoffMs: 150 });
    await waitFor(() => job(id).steps[0]?.state === 'running', 'the plan step to run');

    // The network drops, and the plan finishes while the Mac is offline.
    daemon.dropConnection();
    await waitFor(() => !daemon.connected, 'the disconnect');
    runner.release(job(id).steps[0]!.id);

    // On reconnect the lease is renewed and the queued result is delivered.
    await waitFor(() => job(id).state === 'done', 'the job to finish');
    expect(runner.callsFor('plan')).toHaveLength(1);
    expect(job(id).steps.map((s) => s.attempt)).toEqual([1, 1, 1, 1]);
  });

  it('applies a resent message once', async () => {
    const { id } = newJob(relay);
    const raw = await rawDaemon(relay, config);
    await raw.next('welcome');
    const assigned = await raw.next('assign_step');
    const { stepId, attempt } = assigned.payload;

    const result = { stepId, attempt, outcome: 'succeeded', output: fakeOutput(assigned.payload) };
    const messageId = ulid();
    raw.send('step_result', result, messageId);
    expect((await raw.next('ack')).payload).toMatchObject({ of: messageId, ok: true });
    const after = relay.store.eventsAfter(0).length;

    raw.send('step_result', result, messageId); // the ack was lost; the daemon resends
    expect((await raw.next('ack')).payload).toMatchObject({ of: messageId, ok: true });
    expect(relay.store.eventsAfter(0)).toHaveLength(after);
    expect(job(id).steps.map((s) => s.kind)).toEqual(['plan', 'implement']);
    raw.close();
  });

  it('puts back a step the daemon lost, as soon as it reconnects', async () => {
    const { id } = newJob(relay);
    const first = await rawDaemon(relay, config);
    await first.next('welcome');
    expect((await first.next('assign_step')).payload.attempt).toBe(1);
    first.close(); // the assignment is lost with the connection

    const second = await rawDaemon(relay, config, { running: [] });
    await second.next('welcome');
    const again = await second.next('assign_step', TIMING.leaseMs / 2); // well before the lease would expire
    expect(again.payload).toMatchObject({ stepId: job(id).steps[0]!.id, attempt: 2 });
    second.close();
  });

  it('tells the daemon to stop a step whose job was cancelled', async () => {
    const { id } = newJob(relay);
    const runner = new ControlledRunner();
    run(config, runner);
    const step = await waitFor(() => job(id).steps[0]?.state === 'running' && job(id).steps[0], 'the plan step to run');
    relay.store.cancelJob(id, 'user');
    const signal = runner.signals.get(`${step.id}:1`)!;
    await waitFor(() => signal.aborted, 'the runner to be stopped', TIMING.heartbeatMs * 5);
  });

  it('asks you on the phone and passes your answer back, even across a reconnect', async () => {
    const { id } = newJob(relay);
    const answers: Array<{ allow: boolean; message?: string }> = [];
    const runner = {
      run: async (step: Parameters<FakeRunner['run']>[0], _signal: AbortSignal, context?: { ask: (r: { tool: string; input: unknown; reason: string }) => Promise<{ allow: boolean; message?: string }> }) => {
        if (step.kind === 'plan') {
          answers.push(await context!.ask({ tool: 'Bash', input: { command: 'make' }, reason: 'not read-only' }));
          answers.push(await context!.ask({ tool: 'Bash', input: { command: 'make clean' }, reason: 'not read-only' }));
        }
        return fakeOutput(step);
      },
    };
    const daemon = run(config, runner, { minBackoffMs: 100 });

    const first = await waitFor(() => job(id).approvals.find((a) => a.decision === null), 'a tool request');
    expect(job(id)).toMatchObject({ state: 'needs_approval', pausedFrom: 'planning' });
    relay.store.decideApproval(id, first.id, 'allow', undefined, 'user');
    await waitFor(() => answers.length === 1, 'the answer to reach the runner');
    expect(answers[0]).toEqual({ allow: true });

    // Second request: the Mac drops offline before you answer.
    const second = await waitFor(() => job(id).approvals.find((a) => a.decision === null), 'the second request');
    daemon.dropConnection();
    await waitFor(() => !relay.hub.isOnline(config.deviceId), 'the disconnect');
    relay.store.decideApproval(id, second.id, 'deny', 'not now', 'user');
    await waitFor(() => answers.length === 2, 'the answer after reconnecting');
    expect(answers[1]).toEqual({ allow: false, message: 'not now' });
    await waitFor(() => job(id).state === 'done', 'the job to finish');
  });

  it('waits out a usage limit, then carries on', async () => {
    const { id } = newJob(relay);
    let limited = false;
    const runner = {
      run: async (step: Parameters<FakeRunner['run']>[0]) => {
        if (step.kind === 'plan' && !limited) {
          limited = true;
          throw new RateLimitedError(Date.now() + 300);
        }
        return fakeOutput(step);
      },
    };
    run(config, runner);
    await waitFor(() => job(id).steps[0]?.notBefore, 'the step to wait');
    await waitFor(() => job(id).state === 'done', 'the job to finish');
    expect(job(id).steps[0]).toMatchObject({ attempt: 2, maxAttempts: 4, state: 'succeeded' });
  });

  it('refuses daemons it cannot trust', async () => {
    const forged = await rawDaemon(relay, config, { privateKey: generateDeviceKey().privateKey });
    expect((await forged.closed).code).toBe(CLOSE.unauthorized);

    const old = await rawDaemon(relay, config, { protocol: 0 });
    expect((await old.closed).code).toBe(CLOSE.versionMismatch);

    const silent = await rawDaemon(relay, config, { hello: false });
    const first = await silent.closed;
    expect(first.code).toBe(CLOSE.timeout);

    relay.devices.revoke(config.deviceId, relay.hub.isOnline);
    const revoked = await rawDaemon(relay, config);
    expect(await revoked.closed).toMatchObject({ code: CLOSE.unauthorized, reason: 'revoked' });
  }, 10_000);

  it('disconnects a daemon when its device is revoked', async () => {
    const daemon = run(config, new FakeRunner(5));
    await waitFor(() => daemon.connected, 'the daemon to connect');
    const response = await fetch(`${relay.url}/api/devices/${config.deviceId}/revoke`, {
      method: 'POST',
      headers: { authorization: 'Bearer test' },
    });
    expect(response.status).toBe(200);
    await waitFor(() => !daemon.connected, 'the daemon to be disconnected');
    expect(relay.hub.isOnline(config.deviceId)).toBe(false);
  });

  it('accepts a pairing code once', async () => {
    const { code } = relay.devices.createPairingCode('Mac');
    await pairDevice(relay.url, code, 'Mac');
    await expect(pairDevice(relay.url, code, 'Mac')).rejects.toThrow(/401/);
    // Typed loosely (lowercase, a space instead of the dash, O for 0): still accepted.
    const loose = relay.devices.createPairingCode('Mac').code.toLowerCase().replace('-', ' ').replaceAll('0', 'o');
    await expect(pairDevice(relay.url, loose, 'Mac')).resolves.toMatchObject({ deviceId: expect.any(String) });

    const fresh = relay.devices.createPairingCode('Mac');
    const bad = await fetch(`${relay.url}/api/devices/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: fresh.code, name: 'Mac', publicKey: Buffer.alloc(44).toString('base64') }),
    });
    expect(bad.status).toBe(400);
  });

  it('lists devices with whether they are online', async () => {
    const daemon = run(config, new FakeRunner(5));
    await waitFor(() => daemon.connected, 'the daemon to connect');
    const devices = await (await fetch(`${relay.url}/api/devices`, { headers: { authorization: 'Bearer test' } })).json();
    expect(devices).toMatchObject([{ id: config.deviceId, name: 'Test Mac', online: true, revokedAt: null }]);
  });
});
