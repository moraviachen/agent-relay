/**
 * The Mac side of the relay connection.
 *
 * It dials out (the Mac opens no ports), proves who it is by signing the
 * relay's challenge, runs the steps it is assigned, and reports back. Every
 * report sits in an outbox until the relay acknowledges it, and is resent
 * after a reconnect; the relay ignores repeats. Heartbeats list what it is
 * working on, which keeps those leases alive across short network drops.
 */
import { EventEmitter } from 'node:events';
import {
  CLOSE,
  type Capabilities,
  DAEMON_PROTOCOL_VERSION,
  DAEMON_SIGNATURE_PREFIX,
  ServerMessage,
  ulid,
  type AssignedStep,
  type ChatResult,
  type ChatTurn,
  type DaemonMessage,
  type RunningStep,
  type StepResult,
} from '@relay/protocol/v2';
import WebSocket from 'ws';
import { RateLimitedError, type ToolRequest } from './converse.js';
import { signMessage } from './keys.js';
import type { ChatRunner, StepContext, StepRunner } from './runners/types.js';

export interface DaemonOptions {
  relayUrl: string;
  deviceId: string;
  privateKey: string;
  runner: StepRunner;
  /** Writes chat replies. Without one, chats sent to this machine fail with a note. */
  chat?: ChatRunner;
  /** Shortest gap between progress updates while a chat reply is written. Default 300 ms. */
  chatProgressMs?: number;
  /** Steps run at once. */
  slots?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** How often to try again after being disconnected from the app. Default 30 seconds. */
  pausedRetryMs?: number;
  /** What agents this machine has; sent on every connect and when it changes (protocol 2). */
  capabilities?: () => Promise<Capabilities>;
  /** How often to look again for changes (Ollama started, an agent installed). Default 10 minutes. */
  capabilitiesRefreshMs?: number;
  log?: (message: string) => void;
}

type Report = Extract<DaemonMessage, { type: 'step_started' | 'step_result' | 'approval_request' | 'capabilities' | 'chat_result' }>;
type StepReport = Extract<Report, { type: 'step_started' | 'step_result' | 'approval_request' }>;
const isStepReport = (report: Report): report is StepReport => report.type !== 'capabilities' && report.type !== 'chat_result';

/** How long the daemon waits for your answer itself (the relay denies at 30 minutes). */
const ASK_TIMEOUT_MS = 31 * 60_000;

/** Close codes after which retrying can't help. */
/** Close codes that retrying can't fix: revoked or unknown device, old protocol, another daemon took over. */
export const FATAL_CLOSE: ReadonlySet<number> = new Set<number>([CLOSE.unauthorized, CLOSE.versionMismatch, CLOSE.replaced]);
const FATAL = FATAL_CLOSE;

export class Daemon extends EventEmitter {
  private socket: WebSocket | undefined;
  private ready = false;
  private paused = false;
  private lastCapabilities: string | undefined;
  private capabilitiesTimer: NodeJS.Timeout | undefined;
  private stopped = true;
  private failures = 0;
  private heartbeatMs = 20_000;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  /** Reports not yet acknowledged, in the order they were made. */
  private readonly outbox = new Map<string, Report>();
  private readonly running = new Map<string, { attempt: number; controller: AbortController }>();
  /** `stepId:attempt` already taken, so a repeated assignment is ignored. */
  private readonly taken = new Set<string>();
  /** Chat replies being written, by turn id. */
  private readonly chats = new Map<string, AbortController>();
  /** Tool requests waiting for your answer, by request id. */
  private readonly asking = new Map<string, (answer: { allow: boolean; message?: string }) => void>();

  constructor(private readonly options: DaemonOptions) {
    super();
  }

  get connected(): boolean {
    return this.ready;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  /** Disconnects for good. Running steps are abandoned; their leases expire. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.capabilitiesTimer);
    this.socket?.close(1000, 'daemon stopping');
    for (const { controller } of this.running.values()) controller.abort();
    this.dropChats();
  }

  /** Tests: like a crash. The socket dies, nothing is reported, nothing reconnects. */
  kill(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.socket?.terminate();
    this.outbox.clear();
  }

  /** Tests: like a network drop. The socket dies, but work and the outbox are kept. */
  dropConnection(): void {
    this.socket?.terminate();
  }

  // --- Connection ---------------------------------------------------------------

  private connect(): void {
    const url = `${this.options.relayUrl.replace(/^http/, 'ws').replace(/\/+$/, '')}/daemon`;
    const socket = new WebSocket(url);
    this.socket = socket;
    socket.on('message', (data) => this.receive(socket, String(data)));
    socket.on('error', (error) => this.log(`connection error: ${error.message}`));
    socket.on('close', (code, reason) => this.closed(socket, code, String(reason)));
  }

  private closed(socket: WebSocket, code: number, reason: string): void {
    if (socket !== this.socket) return;
    this.ready = false;
    clearInterval(this.heartbeatTimer);
    // The relay fails a chat reply when the connection drops (you can send it
    // again), so stop writing it rather than finish something nobody will see.
    this.dropChats();
    this.emit('disconnected', code, reason);
    if (this.stopped) return;
    if (FATAL.has(code)) {
      this.log(`relay closed the connection: ${reason || code}. Not retrying.`);
      this.stopped = true;
      this.emit('fatal', code, reason);
      return;
    }
    if (code === CLOSE.paused) {
      // Disconnected on purpose from the app: check back now and then until reconnected.
      if (!this.paused) this.log('disconnected from the app; waiting to be reconnected');
      this.paused = true;
      this.reconnectTimer = setTimeout(() => this.connect(), this.options.pausedRetryMs ?? 30_000);
      return;
    }
    const min = this.options.minBackoffMs ?? 1000;
    const max = this.options.maxBackoffMs ?? 60_000;
    const delay = Math.min(max, min * 2 ** this.failures) * (0.5 + Math.random() / 2);
    this.failures++;
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  private receive(socket: WebSocket, raw: string): void {
    let parsed;
    try {
      parsed = ServerMessage.safeParse(JSON.parse(raw));
    } catch {
      return this.log('relay sent something that is not JSON');
    }
    if (!parsed.success) return this.log(`relay sent an unknown message: ${parsed.error.issues[0]?.message}`);
    const message = parsed.data;
    switch (message.type) {
      case 'challenge':
        return this.sendNow(socket, 'hello', {
          deviceId: this.options.deviceId,
          protocol: DAEMON_PROTOCOL_VERSION,
          signature: signMessage(this.options.privateKey, DAEMON_SIGNATURE_PREFIX + message.payload.nonce),
          slots: this.options.slots ?? 1,
          running: this.runningSteps(),
        });
      case 'welcome':
        this.ready = true;
        this.failures = 0;
        if (this.paused) this.log('reconnected from the app');
        this.paused = false;
        this.sendCapabilities(true);
        this.heartbeatMs = message.payload.heartbeatMs;
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => this.sendNow(socket, 'heartbeat', { running: this.runningSteps() }), this.heartbeatMs);
        for (const report of this.outbox.values()) this.transmit(report);
        this.emit('ready');
        return;
      case 'assign_step':
        return this.assigned(message.payload);
      case 'cancel_step':
        return this.cancelled(message.payload);
      case 'approval_decision': {
        const resolve = this.asking.get(message.payload.requestId);
        this.asking.delete(message.payload.requestId);
        resolve?.({ allow: message.payload.decision === 'allow', message: message.payload.message });
        return;
      }
      case 'chat_turn':
        return this.chatTurn(message.payload);
      case 'cancel_chat_turn':
        return this.dropChat(message.payload.turnId);
      case 'ack':
        return this.acknowledged(message.payload);
    }
  }

  // --- Chats ----------------------------------------------------------------------

  private chatTurn(turn: ChatTurn): void {
    if (this.chats.has(turn.turnId)) return;
    const controller = new AbortController();
    this.chats.set(turn.turnId, controller);
    this.emit('chat', turn);
    const gap = this.options.chatProgressMs ?? 300;
    let lastSent = 0;
    let latest: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    const flush = () => {
      timer = undefined;
      if (latest === undefined || controller.signal.aborted || !this.ready || !this.socket) return;
      lastSent = Date.now();
      this.sendNow(this.socket, 'chat_progress', { turnId: turn.turnId, text: latest.slice(0, 200_000) });
      latest = undefined;
    };
    const onText = (text: string) => {
      latest = text;
      if (timer) return;
      timer = setTimeout(flush, Math.max(0, gap - (Date.now() - lastSent)));
    };
    const done = (payload: ChatResult) => {
      clearTimeout(timer);
      if (this.chats.get(turn.turnId) !== controller) return;
      this.chats.delete(turn.turnId);
      if (!controller.signal.aborted) this.report('chat_result', payload);
      this.emit('chatFinished', turn, payload);
    };
    if (!this.options.chat) {
      return done({ turnId: turn.turnId, outcome: 'failed', error: "This machine's daemon can't chat. Restart it with npm run daemon -- run." });
    }
    this.options.chat.reply(turn, controller.signal, onText).then(
      (reply) =>
        done({
          turnId: turn.turnId,
          outcome: 'succeeded',
          text: reply.text.slice(0, 200_000),
          ...(reply.resumeId ? { resumeId: reply.resumeId.slice(0, 200) } : {}),
          ...(reply.usage ? { usage: reply.usage } : {}),
        }),
      (error: unknown) =>
        done({ turnId: turn.turnId, outcome: 'failed', error: ((error instanceof Error ? error.message : String(error)) || 'the reply failed').slice(0, 4000) }),
    );
  }

  private dropChat(turnId: string): void {
    this.chats.get(turnId)?.abort();
    this.chats.delete(turnId);
    for (const [id, report] of this.outbox) if (report.type === 'chat_result' && report.payload.turnId === turnId) this.outbox.delete(id);
  }

  private dropChats(): void {
    for (const turnId of [...this.chats.keys()]) this.dropChat(turnId);
    for (const [id, report] of this.outbox) if (report.type === 'chat_result') this.outbox.delete(id);
  }

  // --- Work -------------------------------------------------------------------------

  private assigned(step: AssignedStep): void {
    const key = `${step.stepId}:${step.attempt}`;
    if (this.taken.has(key)) return;
    this.remember(key);
    this.running.get(step.stepId)?.controller.abort(); // an older attempt of the same step
    const controller = new AbortController();
    this.running.set(step.stepId, { attempt: step.attempt, controller });
    this.emit('assigned', step);
    this.report('step_started', { stepId: step.stepId, attempt: step.attempt });

    const done = (payload: StepResult) => {
      if (this.running.get(step.stepId)?.controller === controller) this.running.delete(step.stepId);
      if (!controller.signal.aborted) this.report('step_result', payload);
      this.emit('finished', step);
    };
    const usage = () => {
      const report = this.options.runner.takeUsage?.(step);
      return report ? { usage: report } : {};
    };
    const context: StepContext = { ask: (request) => this.ask(step, request, controller.signal) };
    this.options.runner.run(step, controller.signal, context).then(
      (output) => done({ stepId: step.stepId, attempt: step.attempt, outcome: 'succeeded', output, ...usage() }),
      (error: unknown) =>
        done({
          stepId: step.stepId,
          attempt: step.attempt,
          outcome: 'failed',
          error: ((error instanceof Error ? error.message : String(error)) || 'step failed').slice(0, 4000),
          ...usage(),
          ...(error instanceof RateLimitedError ? { retryAt: error.retryAt } : {}),
        }),
    );
  }

  /** Sends a tool request to the relay and waits for your answer. */
  private ask(step: AssignedStep, request: ToolRequest, signal: AbortSignal): Promise<{ allow: boolean; message?: string }> {
    const requestId = ulid();
    return new Promise((resolve) => {
      const finish = (answer: { allow: boolean; message?: string }) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.asking.delete(requestId);
        resolve(answer);
      };
      const onAbort = () => finish({ allow: false, message: 'The step was stopped.' });
      const timer = setTimeout(() => finish({ allow: false, message: 'Nobody answered in time.' }), ASK_TIMEOUT_MS);
      signal.addEventListener('abort', onAbort);
      this.asking.set(requestId, finish);
      this.emit('asking', step, request);
      this.report('approval_request', {
        stepId: step.stepId,
        attempt: step.attempt,
        requestId,
        tool: request.tool,
        input: JSON.parse(JSON.stringify(request.input ?? null)),
        reason: request.reason.slice(0, 1000),
      });
    });
  }

  private cancelled({ stepId, attempt, reason }: RunningStep & { reason: string }): void {
    const running = this.running.get(stepId);
    if (running?.attempt === attempt) {
      running.controller.abort();
      this.running.delete(stepId);
    }
    for (const [id, report] of this.outbox) {
      if (isStepReport(report) && report.payload.stepId === stepId && report.payload.attempt === attempt) this.outbox.delete(id);
    }
    this.log(`dropped step ${stepId} (attempt ${attempt}): ${reason}`);
    this.emit('cancelled', stepId, attempt, reason);
  }

  private acknowledged({ of, ok, code, error }: { of: string; ok: boolean; code?: string; error?: string }): void {
    const report = this.outbox.get(of);
    this.outbox.delete(of);
    if (ok || !report) return;
    if (report.type === 'capabilities') return this.log(`relay refused this machine's agent list: ${error ?? code}`);
    if (report.type === 'chat_result') return this.log(`relay refused a chat reply: ${error ?? code}`);
    this.log(`relay refused ${report.type} for step ${report.payload.stepId}: ${error ?? code}`);
    if (code === 'stale_attempt') this.cancelled({ ...report.payload, reason: error ?? 'stale attempt' });
  }

  /** What heartbeats and hello list: steps being worked on, plus results not yet acked. */
  private runningSteps(): RunningStep[] {
    const steps = new Map<string, RunningStep>();
    for (const [stepId, { attempt }] of this.running) steps.set(`${stepId}:${attempt}`, { stepId, attempt });
    for (const report of this.outbox.values()) {
      if (!isStepReport(report)) continue;
      const { stepId, attempt } = report.payload;
      steps.set(`${stepId}:${attempt}`, { stepId, attempt });
    }
    return [...steps.values()];
  }

  // --- Sending ------------------------------------------------------------------------

  /** Tells the relay what agents this machine has. A failed check never blocks the connection. */
  private sendCapabilities(always: boolean): void {
    const detect = this.options.capabilities;
    if (!detect) return;
    if (!this.capabilitiesTimer) {
      this.capabilitiesTimer = setInterval(() => this.ready && this.sendCapabilities(false), this.options.capabilitiesRefreshMs ?? 600_000);
      this.capabilitiesTimer.unref();
    }
    void detect().then(
      (capabilities) => {
        const json = JSON.stringify(capabilities);
        if (!always && json === this.lastCapabilities) return;
        this.lastCapabilities = json;
        // Replace an unsent older report instead of queueing both.
        for (const [id, report] of this.outbox) if (report.type === 'capabilities') this.outbox.delete(id);
        this.report('capabilities', capabilities);
      },
      (error: unknown) => this.log(`couldn't check this machine's agents: ${(error as Error).message}`),
    );
  }

  /** Queues a report until acked; sends it now if connected. */
  private report<T extends Report['type']>(type: T, payload: Extract<Report, { type: T }>['payload']): void {
    const report = { id: ulid(), type, payload } as Report;
    this.outbox.set(report.id, report);
    if (this.ready) this.transmit(report);
  }

  private transmit(report: Report): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(report));
  }

  private sendNow(socket: WebSocket, type: string, payload: unknown): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: ulid(), type, payload }));
  }

  private remember(key: string): void {
    this.taken.add(key);
    if (this.taken.size > 1000) this.taken.delete(this.taken.values().next().value!);
  }

  private log(message: string): void {
    (this.options.log ?? ((line: string) => console.log(`[daemon] ${line}`)))(message);
  }
}
