/**
 * Messages between the relay and a Mac daemon over the /daemon WebSocket.
 *
 * Connecting: the relay sends `challenge`; the daemon answers `hello`, signed
 * with its device key; the relay answers `welcome` (or closes the socket).
 *
 * Delivery: every daemon message except `heartbeat` is acknowledged once the
 * relay has stored its effect, and the daemon resends unacknowledged messages
 * after a reconnect. The relay records message ids, so a resend is acked but
 * not applied twice. Relay -> daemon messages are not resent: leases are the
 * source of truth, so a lost `assign_step` simply expires and is reassigned.
 * The exception is `approval_decision`: the relay sends it again for every
 * step a reconnecting daemon is still running (the daemon ignores repeats).
 */
import { z } from 'zod';
import { Ack, Envelope, Ulid } from './envelope.js';
import { AgentChoice, AgentId, Capabilities, type MachineAgentsView } from './agents.js';
import { StepInput, StepKind } from './steps.js';

/** The daemon signs `${DAEMON_SIGNATURE_PREFIX}${nonce}` with its Ed25519 key. */
export const DAEMON_SIGNATURE_PREFIX = 'agent-relay-daemon-v1:';

/** WebSocket close codes the relay uses. */
export const CLOSE = {
  badMessage: 4400,
  unauthorized: 4401,
  replaced: 4409, //       the same device connected again
  versionMismatch: 4426,
  timeout: 4408, //        no hello in time, or no heartbeat for too long
  paused: 4423, //         disconnected from the app: try again now and then, quietly
} as const;

const Attempt = z.number().int().min(1);

/** A step the daemon is working on (or holds an unsent result for). */
export const RunningStep = z.object({ stepId: Ulid, attempt: Attempt });
export type RunningStep = z.infer<typeof RunningStep>;

export const AssignedStep = z.object({
  stepId: Ulid,
  jobId: Ulid,
  kind: StepKind,
  attempt: Attempt,
  input: StepInput,
  /** Folder on the Mac the job is for. */
  projectPath: z.string(),
  /** Branch that collects the job's commits (created from HEAD by the first step). */
  branch: z.string().regex(/^relay\/[a-z0-9-]+$/),
  leaseMs: z.number().int().min(1),
  /** Which agent and model to run this step with (protocol 2). Older relays don't send it. */
  agent: AgentChoice.optional(),
});
export type AssignedStep = z.infer<typeof AssignedStep>;

// --- Relay -> daemon -----------------------------------------------------------

const msg = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  Envelope.extend({ type: z.literal(type), payload });

/** One reply in a chat (protocol 3): no project, no tools, the agent's conversation resumed. */
export const ChatTurn = z.object({
  turnId: Ulid,
  chatId: Ulid,
  agent: AgentChoice,
  /** Your latest message. Earlier ones are in the agent's own resumed conversation. */
  prompt: z.string().min(1).max(50_000),
  /** From the previous reply, to continue the same conversation. */
  resumeId: z.string().max(200).optional(),
});
export type ChatTurn = z.infer<typeof ChatTurn>;

export const ServerMessage = z.discriminatedUnion('type', [
  msg('challenge', z.object({ nonce: z.string().min(16) })),
  msg('welcome', z.object({ deviceId: Ulid, heartbeatMs: z.number().int().min(1), leaseMs: z.number().int().min(1) })),
  msg('assign_step', AssignedStep),
  msg('cancel_step', RunningStep.extend({ reason: z.string() })),
  msg('approval_decision', ApprovalDecisionPayload()),
  msg('chat_turn', ChatTurn),
  msg('cancel_chat_turn', z.object({ turnId: Ulid, reason: z.string() })),
  Ack,
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

// --- Daemon -> relay -----------------------------------------------------------

export const UsageReport = z.object({
  /** Which agent ran (protocol 2). */
  agent: AgentId.optional(),
  model: z.string().max(100),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  costUsd: z.number().min(0),
});
export type UsageReport = z.infer<typeof UsageReport>;

export const StepResult = z.discriminatedUnion('outcome', [
  RunningStep.extend({ outcome: z.literal('succeeded'), output: z.unknown(), usage: UsageReport.optional() }),
  RunningStep.extend({
    outcome: z.literal('failed'),
    error: z.string().min(1).max(4000),
    usage: UsageReport.optional(),
    /** Set when Claude's usage limit stopped the step: retry then, without using up an attempt. */
    retryAt: z.number().int().optional(),
  }),
]);

/** The reply so far, while it's being written. Sent a few times a second at most; not acknowledged. */
export const ChatProgress = z.object({ turnId: Ulid, text: z.string().max(200_000) });

export const ChatResult = z.discriminatedUnion('outcome', [
  z.object({
    turnId: Ulid,
    outcome: z.literal('succeeded'),
    text: z.string().max(200_000),
    resumeId: z.string().max(200).optional(),
    usage: UsageReport.optional(),
  }),
  z.object({ turnId: Ulid, outcome: z.literal('failed'), error: z.string().min(1).max(4000), usage: UsageReport.optional() }),
]);
export type ChatResult = z.infer<typeof ChatResult>;

/** An agent wants to use a tool the Mac's rules don't allow by themselves: ask the phone. */
export const ApprovalRequest = RunningStep.extend({
  /** Chosen by the daemon; also the approval's id at the relay. */
  requestId: Ulid,
  tool: z.string().min(1).max(100),
  input: z.unknown(),
  /** Why the Mac's rules didn't decide it. */
  reason: z.string().max(1000),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

function ApprovalDecisionPayload() {
  return RunningStep.extend({
    requestId: Ulid,
    decision: z.enum(['allow', 'deny']),
    message: z.string().max(1000).optional(),
  });
}
export const ApprovalDecision = ApprovalDecisionPayload();
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;
export type StepResult = z.infer<typeof StepResult>;

export const DaemonMessage = z.discriminatedUnion('type', [
  msg(
    'hello',
    z.object({
      deviceId: Ulid,
      protocol: z.number().int(),
      /** base64 Ed25519 signature of DAEMON_SIGNATURE_PREFIX + nonce. */
      signature: z.string().min(1),
      /** How many steps it runs at once. */
      slots: z.number().int().min(1).max(8).default(1),
      running: z.array(RunningStep).max(64).default([]),
    }),
  ),
  msg('heartbeat', z.object({ running: z.array(RunningStep).max(64) })),
  msg('step_started', RunningStep),
  msg('step_result', StepResult),
  msg('approval_request', ApprovalRequest),
  /** What agents the machine has (on every connect, and when that changes). */
  msg('capabilities', Capabilities),
  msg('chat_progress', ChatProgress),
  msg('chat_result', ChatResult),
  Ack,
]);
export type DaemonMessage = z.infer<typeof DaemonMessage>;

// --- Pairing (HTTP) --------------------------------------------------------------

export const CreatePairingCodeBody = z.object({ name: z.string().trim().min(1).max(100).optional() });

export const PairDeviceBody = z.object({
  /** The one-time code shown in the web app, e.g. "K7QM-2XPA". */
  code: z.string().trim().min(8).max(20),
  name: z.string().trim().min(1).max(100),
  /** base64 DER (SPKI) Ed25519 public key. The private key never leaves the Mac. */
  publicKey: z.string().min(40).max(200),
});
export type PairDeviceBody = z.infer<typeof PairDeviceBody>;

export interface PairingCodeView {
  code: string;
  expiresAt: number;
}

export interface DeviceView extends MachineAgentsView {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
  online: boolean;
  /** Disconnected from the app: still paired, takes no work until reconnected. */
  pausedAt: number | null;
}

// --- Connecting without a code (HTTP) ---------------------------------------------
// The machine asks to connect and shows a short code; you enter or confirm that
// code on a signed-in screen and allow it; the machine collects its device id by
// polling with signatures from the key it asked with.

/** What a polling machine signs: `${CONNECT_SIGNATURE_PREFIX}${requestId}:${timestamp}`. */
export const CONNECT_SIGNATURE_PREFIX = 'agent-relay-connect-v1:';

export const StartConnectBody = z.object({
  name: z.string().trim().min(1).max(100),
  /** base64 DER (SPKI) Ed25519 public key. The private key never leaves the machine. */
  publicKey: z.string().min(40).max(200),
  os: z.string().trim().min(1).max(40).optional(),
  arch: z.string().trim().min(1).max(40).optional(),
});
export type StartConnectBody = z.infer<typeof StartConnectBody>;

export interface StartConnectView {
  requestId: string;
  /** Shown on the machine, e.g. "K7QM-2XPA". Only its hash is stored. */
  code: string;
  expiresAt: number;
  /** Opens the connect screen with the code filled in. */
  verifyUrl: string;
  pollIntervalMs: number;
}

export const LookupConnectBody = z.object({ code: z.string().trim().min(8).max(20) });

export const ApproveConnectBody = z.object({ name: z.string().trim().min(1).max(100).optional() });

export const PollConnectBody = z.object({
  requestId: Ulid,
  timestamp: z.number().int().positive(),
  signature: z.string().min(40).max(200),
});
export type PollConnectBody = z.infer<typeof PollConnectBody>;

export type ConnectStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ConnectRequestView {
  id: string;
  name: string;
  os: string | null;
  arch: string | null;
  status: ConnectStatus;
  createdAt: number;
  expiresAt: number;
  deviceId: string | null;
}

export type PollConnectView = { status: 'pending' | 'denied' | 'expired' } | { status: 'approved'; deviceId: string };
