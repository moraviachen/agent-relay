/**
 * Keeps one WebSocket per paired Mac and hands it work.
 *
 * - Authenticates each connection with a signed challenge.
 * - Leases queued steps to connected daemons that have a free slot.
 * - Renews leases from heartbeats; tells the daemon to drop a step whose
 *   lease is no longer its own (cancelled, expired and handed out again).
 * - Applies daemon messages at most once (RelayStore.handleOnce) and acks them.
 * - Every tick, expires leases that ran out, which retries or fails the step.
 *
 * - Hands chat turns (protocol 3) to the chat's machine, one at a time, and
 *   streams the reply into the chat as the machine writes it.
 *
 * Nothing here is the source of truth: if the hub forgets a connection or a
 * message is lost, leases run out and the work is handed out again.
 */
import { randomBytes } from 'node:crypto';
import {
  CHATS_SINCE_PROTOCOL,
  CLOSE,
  DAEMON_PROTOCOL_VERSION,
  MIN_DAEMON_PROTOCOL_VERSION,
  DAEMON_SIGNATURE_PREFIX,
  DaemonMessage,
  ulid,
  type ApprovalView,
  type AssignedStep,
  type RunningStep,
  type ServerMessage,
  type StepView,
} from '@relay/protocol/v2';
import type { WebSocket } from 'ws';
import type { DeviceStore } from '../store/DeviceStore.js';
import { StoreError, type RelayStore } from '../store/RelayStore.js';

export interface HubOptions {
  /** How long a daemon holds a step without renewing it. */
  leaseMs: number;
  /** How often daemons send heartbeats (renewing their leases). */
  heartbeatMs: number;
  /** How often the hub expires leases and looks for work to hand out. */
  tickMs: number;
  /** A connection that hasn't said a valid hello by then is closed. */
  helloTimeoutMs: number;
  /** Handled message ids are kept this long. */
  inboxRetentionMs: number;
  /** A tool request nobody answers is denied after this long. */
  approvalTimeoutMs: number;
  /** A chat reply still unfinished after this long fails (you can send it again). */
  chatTurnTimeoutMs: number;
}

export const DEFAULT_HUB_OPTIONS: HubOptions = {
  leaseMs: 60_000,
  heartbeatMs: 20_000,
  tickMs: 5_000,
  helloTimeoutMs: 10_000,
  inboxRetentionMs: 7 * 24 * 3_600_000,
  approvalTimeoutMs: 30 * 60_000,
  chatTurnTimeoutMs: 15 * 60_000,
};

export const CHAT_DISCONNECTED = 'The machine disconnected before it finished answering. Send it again.';

interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(error: unknown): void;
}

type Outgoing = ServerMessage extends infer M ? (M extends { type: infer T; payload: infer P } ? { type: T; payload: P } : never) : never;

export class DaemonHub {
  private readonly live = new Map<string, DaemonConnection>();
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  private dispatchQueued = false;
  readonly options: HubOptions;

  constructor(
    private readonly store: RelayStore,
    private readonly devices: DeviceStore,
    private readonly log: Logger,
    options: Partial<HubOptions> = {},
  ) {
    const given = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
    this.options = { ...DEFAULT_HUB_OPTIONS, ...given };
  }

  start(): void {
    if (this.timer) return;
    this.unsubscribe = this.store.subscribe((event) => {
      if (event.type === 'step.upsert' && event.step.state === 'queued') this.scheduleDispatch();
      if (event.type === 'approval.upsert' && event.approval.decision) this.forwardDecision(event.approval);
      if (event.type === 'chat.message.upsert' && event.message.state === 'queued') this.scheduleDispatch();
    });
    this.timer = setInterval(() => this.tick(), this.options.tickMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    for (const connection of this.live.values()) connection.close(1001, 'relay is shutting down');
    this.live.clear();
  }

  isOnline = (deviceId: string): boolean => this.live.has(deviceId);

  accept(socket: WebSocket): void {
    new DaemonConnection(this, socket, this.options.helloTimeoutMs);
  }

  /** Disconnects a device that was just revoked. */
  /** Closes a machine's connection: for good (revoked), or until it's reconnected (`paused`). */
  disconnect(deviceId: string, reason: string, code: number = CLOSE.unauthorized): void {
    this.live.get(deviceId)?.close(code, reason);
  }

  /** Tells machines to stop writing these chat replies (the chat was deleted). */
  cancelChatTurns(turns: Array<{ turnId: string; deviceId: string }>, reason: string): void {
    for (const { turnId, deviceId } of turns) this.live.get(deviceId)?.send({ type: 'cancel_chat_turn', payload: { turnId, reason } });
  }

  /** Expires leases, drops silent connections, and hands out work. Runs every tickMs. */
  tick(): void {
    try {
      const expired = this.store.expireLeases();
      if (expired) this.log.info(`${expired} lease(s) expired`);
      const silentFor = 3 * this.options.heartbeatMs;
      for (const connection of this.live.values()) {
        if (Date.now() - connection.lastSeen > silentFor) connection.close(CLOSE.timeout, 'no heartbeat');
      }
      this.store.pruneInbox(this.options.inboxRetentionMs);
      const unanswered = this.store.expireApprovals(this.options.approvalTimeoutMs);
      if (unanswered) this.log.info(`${unanswered} tool request(s) denied: nobody answered`);
      const slow = this.store.failChatTurns(
        { startedBefore: Date.now() - this.options.chatTurnTimeoutMs },
        `No answer after ${Math.round(this.options.chatTurnTimeoutMs / 60_000)} minutes. Send it again.`,
      );
      if (slow) this.log.info(`${slow} chat repl(ies) timed out`);
      this.dispatchAll();
    } catch (error) {
      this.log.error(error);
    }
  }

  // --- Called by connections ------------------------------------------------

  /** @internal */
  hello(connection: DaemonConnection, message: Extract<DaemonMessage, { type: 'hello' }>): void {
    const { deviceId, protocol, signature, slots, running } = message.payload;
    if (protocol < MIN_DAEMON_PROTOCOL_VERSION || protocol > DAEMON_PROTOCOL_VERSION) {
      connection.close(
        CLOSE.versionMismatch,
        `relay speaks protocol v${MIN_DAEMON_PROTOCOL_VERSION}-${DAEMON_PROTOCOL_VERSION}, daemon v${protocol}; update ${protocol > DAEMON_PROTOCOL_VERSION ? 'the relay' : 'the daemon'}`,
      );
      return;
    }
    const check = this.devices.verify(deviceId, DAEMON_SIGNATURE_PREFIX + connection.nonce, signature);
    if (check !== 'ok') {
      this.log.warn(`daemon refused: ${check}`);
      connection.close(CLOSE.unauthorized, check);
      return;
    }
    if (this.devices.isPaused(deviceId)) {
      connection.close(CLOSE.paused, 'disconnected from the app');
      return;
    }
    const previous = this.live.get(deviceId);
    if (previous && previous !== connection) previous.close(CLOSE.replaced, 'the same device connected again');

    connection.authenticate(deviceId, slots, protocol);
    // A reply the machine was writing over an earlier connection is lost with it.
    this.store.failChatTurns({ deviceId }, CHAT_DISCONNECTED);
    this.live.set(deviceId, connection);
    this.devices.touch(deviceId);
    connection.send({ type: 'welcome', payload: { deviceId, heartbeatMs: this.options.heartbeatMs, leaseMs: this.options.leaseMs } });

    // Steps leased to this device that it no longer knows about (an assignment
    // lost with the old connection) go back to the queue now instead of
    // blocking a slot until their lease runs out.
    const known = new Set(running.map((step) => `${step.stepId}:${step.attempt}`));
    for (const step of this.store.openStepsFor(deviceId)) {
      if (!known.has(`${step.id}:${step.attempt}`)) this.attempt(() => this.store.failStep(step.id, step.attempt, 'the daemon reconnected without this step', `device:${deviceId}`));
    }
    this.renew(connection, running);
    // Answers given while the daemon was away (it ignores ones it already has).
    for (const { stepId, attempt } of running) {
      for (const approval of this.store.decidedApprovals(stepId, attempt)) this.sendDecision(connection, approval);
    }
    this.log.info(`daemon ${deviceId} connected (${running.length} step(s) still running)`);
    this.dispatch(connection);
  }

  /** @internal */
  heartbeat(connection: DaemonConnection, running: RunningStep[]): void {
    this.devices.touch(connection.deviceId!);
    this.renew(connection, running);
  }

  /** @internal */
  handle(
    connection: DaemonConnection,
    message: Extract<DaemonMessage, { type: 'step_started' | 'step_result' | 'approval_request' | 'capabilities' | 'chat_result' }>,
  ): void {
    const deviceId = connection.deviceId!;
    const actor = `device:${deviceId}`;
    const outcome = this.store.handleOnce(deviceId, message.id, () => {
      if (message.type === 'capabilities') return void this.devices.setCapabilities(deviceId, message.payload);
      if (message.type === 'chat_result') return void this.store.finishChatTurn(deviceId, message.payload);
      if (message.type === 'approval_request') return void this.store.requestApproval(message.payload, actor);
      const { stepId, attempt } = message.payload;
      if (message.type === 'step_started') return void this.store.startStep(stepId, attempt, actor);
      const result = message.payload;
      if (result.outcome === 'succeeded') return void this.store.succeedStep(stepId, attempt, result.output, actor, result.usage);
      return void this.store.failStep(stepId, attempt, result.error, actor, result.usage, result.retryAt);
    });
    connection.send({
      type: 'ack',
      payload: outcome.ok ? { of: message.id, ok: true } : { of: message.id, ok: false, code: outcome.code, error: outcome.error },
    });
    if (message.type === 'step_result' || message.type === 'chat_result') this.scheduleDispatch();
  }

  /** @internal The reply so far: not acknowledged, and a late or stray one is ignored. */
  chatProgress(connection: DaemonConnection, payload: { turnId: string; text: string }): void {
    this.store.chatProgress(connection.deviceId!, payload.turnId, payload.text);
  }

  /** @internal */
  closed(connection: DaemonConnection): void {
    if (connection.deviceId && this.live.get(connection.deviceId) === connection) {
      this.live.delete(connection.deviceId);
      this.log.info(`daemon ${connection.deviceId} disconnected`);
      try {
        this.store.failChatTurns({ deviceId: connection.deviceId }, CHAT_DISCONNECTED);
      } catch (error) {
        this.log.error(error);
      }
    }
  }

  /** @internal */
  reportError(error: unknown): void {
    this.log.error(error);
  }

  // --- Internals --------------------------------------------------------------

  private forwardDecision(approval: ApprovalView): void {
    const lease = this.store.leaseOf(approval.stepId);
    if (!lease || lease.attempt !== approval.attempt) return;
    const connection = this.live.get(lease.deviceId);
    if (connection) this.sendDecision(connection, approval);
  }

  private sendDecision(connection: DaemonConnection, approval: ApprovalView): void {
    if (!approval.decision) return;
    connection.send({
      type: 'approval_decision',
      payload: {
        stepId: approval.stepId,
        attempt: approval.attempt,
        requestId: approval.id,
        decision: approval.decision,
        ...(approval.note ? { message: approval.note } : {}),
      },
    });
  }

  private renew(connection: DaemonConnection, running: RunningStep[]): void {
    for (const { stepId, attempt } of running) {
      try {
        this.store.renewLease(stepId, attempt, this.options.leaseMs);
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        connection.send({ type: 'cancel_step', payload: { stepId, attempt, reason: error.message } });
      }
    }
  }

  private scheduleDispatch(): void {
    if (this.dispatchQueued) return;
    this.dispatchQueued = true;
    setImmediate(() => {
      this.dispatchQueued = false;
      this.dispatchAll();
    });
  }

  private dispatchAll(): void {
    for (const connection of this.live.values()) this.dispatch(connection);
  }

  private dispatch(connection: DaemonConnection): void {
    if (!connection.ready) return;
    // Chats don't use step slots: a reply is short, and only one runs per machine.
    if (connection.protocol >= CHATS_SINCE_PROTOCOL) {
      const turn = this.store.claimChatTurn(connection.deviceId!);
      if (turn) connection.send({ type: 'chat_turn', payload: turn });
    }
    let open = this.store.openStepsFor(connection.deviceId!).length;
    while (open < connection.slots) {
      const step = this.store.claimStep(connection.deviceId!, this.options.leaseMs);
      if (!step) return;
      open++;
      connection.send({ type: 'assign_step', payload: this.assignment(step) });
    }
  }

  private assignment(step: StepView): AssignedStep {
    return {
      stepId: step.id,
      jobId: step.jobId,
      kind: step.kind,
      attempt: step.attempt,
      input: step.input,
      ...this.store.workspaceForJob(step.jobId),
      leaseMs: this.options.leaseMs,
      ...(step.agent ? { agent: { agent: step.agent, ...(step.model ? { model: step.model } : {}) } } : {}),
    };
  }

  private attempt(fn: () => unknown): void {
    try {
      fn();
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
    }
  }
}

/** One daemon's WebSocket: challenge, hello, then messages routed to the hub. */
class DaemonConnection {
  readonly nonce = randomBytes(24).toString('base64url');
  deviceId: string | undefined;
  slots = 1;
  protocol = 1;
  ready = false;
  lastSeen = Date.now();
  private readonly helloTimer: NodeJS.Timeout;

  constructor(
    private readonly hub: DaemonHub,
    private readonly socket: WebSocket,
    helloTimeoutMs: number,
  ) {
    this.helloTimer = setTimeout(() => this.close(CLOSE.timeout, 'no hello'), helloTimeoutMs);
    socket.on('message', (data) => this.receive(String(data)));
    socket.on('close', () => {
      clearTimeout(this.helloTimer);
      this.ready = false;
      hub.closed(this);
    });
    socket.on('error', () => this.socket.terminate());
    this.send({ type: 'challenge', payload: { nonce: this.nonce } });
  }

  authenticate(deviceId: string, slots: number, protocol: number): void {
    clearTimeout(this.helloTimer);
    this.deviceId = deviceId;
    this.slots = slots;
    this.protocol = protocol;
    this.ready = true;
  }

  send(message: Outgoing): void {
    if (this.socket.readyState !== this.socket.OPEN) return;
    this.socket.send(JSON.stringify({ id: ulid(), ...message }));
  }

  close(code: number, reason: string): void {
    this.ready = false;
    this.socket.close(code, reason.slice(0, 120));
  }

  private receive(raw: string): void {
    this.lastSeen = Date.now();
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return this.close(CLOSE.badMessage, 'not JSON');
    }
    const parsed = DaemonMessage.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return this.close(CLOSE.badMessage, `bad message: ${issue?.path.join('.')} ${issue?.message}`);
    }
    const message = parsed.data;
    try {
      if (!this.ready) {
        if (message.type !== 'hello') return this.close(CLOSE.badMessage, 'expected hello');
        return this.hub.hello(this, message);
      }
      switch (message.type) {
        case 'hello':
          return this.close(CLOSE.badMessage, 'already said hello');
        case 'ack':
          return;
        case 'heartbeat':
          return this.hub.heartbeat(this, message.payload.running);
        case 'step_started':
        case 'step_result':
        case 'approval_request':
        case 'capabilities':
        case 'chat_result':
          return this.hub.handle(this, message);
        case 'chat_progress':
          return this.hub.chatProgress(this, message.payload);
      }
    } catch (error) {
      this.hub.reportError(error);
      this.close(1011, 'relay error');
    }
  }
}
