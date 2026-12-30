import type { AddressInfo } from 'node:net';
import { DAEMON_PROTOCOL_VERSION, DAEMON_SIGNATURE_PREFIX, ulid, type AssignedStep, type JobDetail, type ServerMessage } from '@relay/protocol/v2';
import { createRelay, type Relay } from '@relay/relay/app';
import { openDatabase } from '@relay/relay/db';
import WebSocket from 'ws';
import type { Identity as DaemonConfig } from '../src/config.js';
import { Daemon } from '../src/Daemon.js';
import { signMessage } from '../src/keys.js';
import { pairDevice } from '../src/pair.js';
import { fakeOutput } from '../src/runners/fake.js';
import type { StepRunner } from '../src/runners/types.js';

/** Short timings so lease expiry and heartbeats happen in milliseconds. */
export const TIMING = { leaseMs: 800, heartbeatMs: 150, tickMs: 50, helloTimeoutMs: 1000 };

export interface TestRelay extends Relay {
  url: string;
  close(): Promise<void>;
}

export async function startRelay(): Promise<TestRelay> {
  const { migrate } = await import('@relay/relay/db');
  const db = openDatabase(':memory:');
  migrate(db);
  const relay = createRelay({ db, devToken: 'test', hub: TIMING });
  await relay.app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = relay.app.server.address() as AddressInfo;
  return { ...relay, url: `http://127.0.0.1:${port}`, close: () => relay.app.close() };
}

export async function pair(relay: TestRelay, name = 'Test Mac'): Promise<DaemonConfig> {
  const { code } = relay.devices.createPairingCode(name);
  return pairDevice(relay.url, code, name);
}

export function newJob(relay: TestRelay, prompt = 'Build it'): JobDetail {
  const project = relay.store.createProject({ name: 'demo', path: '~/Projects/demo' });
  return relay.store.createJob({ projectId: project.id, prompt, autopilot: true }, 'user');
}

export function startDaemon(config: DaemonConfig, runner: StepRunner, extra: { minBackoffMs?: number } = {}): Daemon {
  const daemon = new Daemon({ ...config, runner, minBackoffMs: extra.minBackoffMs ?? 30, maxBackoffMs: 200, log: () => {} });
  daemon.start();
  return daemon;
}

/** A runner the test controls: each step waits until released (or answers at once with `auto`). */
export class ControlledRunner implements StepRunner {
  readonly calls: AssignedStep[] = [];
  readonly signals = new Map<string, AbortSignal>();
  private readonly waiting = new Map<string, () => void>();

  constructor(private readonly auto: (step: AssignedStep) => boolean = () => false) {}

  run(step: AssignedStep, signal: AbortSignal): Promise<unknown> {
    this.calls.push(step);
    this.signals.set(`${step.stepId}:${step.attempt}`, signal);
    if (this.auto(step)) return Promise.resolve(fakeOutput(step));
    return new Promise((resolve, reject) => {
      this.waiting.set(step.stepId, () => resolve(fakeOutput(step)));
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }

  release(stepId: string): void {
    this.waiting.get(stepId)?.();
    this.waiting.delete(stepId);
  }

  callsFor(kind: AssignedStep['kind']): AssignedStep[] {
    return this.calls.filter((call) => call.kind === kind);
  }
}

export async function waitFor<T>(check: () => T | undefined | false, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A hand-driven daemon connection, for sending exactly the messages a test needs. */
export async function rawDaemon(
  relay: TestRelay,
  config: DaemonConfig,
  options: { protocol?: number; privateKey?: string; running?: Array<{ stepId: string; attempt: number }>; hello?: boolean } = {},
) {
  const socket = new WebSocket(`${relay.url.replace('http', 'ws')}/daemon`);
  const received: ServerMessage[] = [];
  socket.on('message', (data) => received.push(JSON.parse(String(data))));
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.on('close', (code, reason) => resolve({ code, reason: String(reason) })),
  );

  const next = async <T extends ServerMessage['type']>(type: T, timeoutMs = 3000) => {
    const message = await waitFor(() => {
      const index = received.findIndex((m) => m.type === type);
      return index >= 0 ? received.splice(index, 1)[0] : undefined;
    }, `a ${type} message`, timeoutMs);
    return message as Extract<ServerMessage, { type: T }>;
  };
  const send = (type: string, payload: unknown, id = ulid()) => {
    socket.send(JSON.stringify({ id, type, payload }));
    return id;
  };

  const challenge = await next('challenge');
  if (options.hello !== false) {
    send('hello', {
      deviceId: config.deviceId,
      protocol: options.protocol ?? DAEMON_PROTOCOL_VERSION,
      signature: signMessage(options.privateKey ?? config.privateKey, DAEMON_SIGNATURE_PREFIX + challenge.payload.nonce),
      slots: 1,
      running: options.running ?? [],
    });
  }
  return { socket, received, next, send, closed, close: () => socket.close() };
}
