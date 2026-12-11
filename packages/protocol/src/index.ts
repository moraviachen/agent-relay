/**
 * Wire protocol shared by the server and every client.
 *
 * Rule of thumb: the server owns all state. Clients render `SessionSummary`
 * and `TranscriptItem`s and only ever *ask* for changes through the REST API.
 * Every change the server makes is broadcast as a `RelayEvent`, so any number
 * of clients (phone, laptop, a future native app) stay in sync.
 *
 * Adding a feature usually means: add a field or a new `TranscriptItem` kind
 * here, emit it from the server, and add one renderer in the web UI.
 */

export const API_VERSION = 1;

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export type SessionStatus =
  | 'starting'
  | 'idle' //             waiting for your next instruction
  | 'running' //          the agent is working
  | 'awaiting_input' //   blocked on an approval from you
  | 'error'
  | 'stopped';

export interface TokenUsage {
  /** Includes cached context that was re-read. */
  inputTokens: number;
  outputTokens: number;
  /** Claude Code's estimate of what this would cost on the API (USD). Not your plan's bill; 0 for local models. */
  costUsd?: number;
}

/** "Always allow" rule for one session. */
export interface AutoAllowRule {
  id: string;
  toolName: string;
  /** For Bash: only simple commands starting with this program (no &&, ;, | etc.). */
  commandPrefix?: string;
  /** Human-readable, e.g. "Bash: npm …" or "All Edit". */
  label: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  /** Backend id, e.g. "claude-code", "local" or "mock". */
  backend: string;
  /** Human label of the backend at creation time, e.g. "Local · gpt-oss:20b". */
  backendLabel: string;
  /** True when the backend runs on this Mac (no API usage). */
  backendIsLocal: boolean;
  workdir: string;
  /** Set on worker sessions started by delegation: the orchestrating session. */
  parentId?: string;
  /** Backend id this session may delegate routine work to, if enabled. */
  delegateTo?: string;
  /** Tokens this session's agent has used (input includes cached context). */
  usage: TokenUsage;
  /** Permission requests this session approves automatically, set from approval cards. */
  autoAllow: AutoAllowRule[];
  status: SessionStatus;
  /** Number of approvals waiting on you. */
  pendingApprovals: number;
  /** One-line preview of the latest activity, for list views. */
  preview: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

interface ItemBase {
  id: string;
  at: string;
}

export interface UserMessageItem extends ItemBase {
  kind: 'user';
  text: string;
}

export interface AssistantMessageItem extends ItemBase {
  kind: 'assistant';
  /** Markdown. Grows while `streaming` is true. */
  text: string;
  streaming: boolean;
}

export type ToolStatus = 'running' | 'ok' | 'error';

export interface ToolCallItem extends ItemBase {
  kind: 'tool';
  toolName: string;
  /** Short human-readable summary, e.g. "npm test" or "src/app.ts". */
  summary: string;
  input: unknown;
  status: ToolStatus;
  /** Truncated output for display. */
  output?: string;
}

export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'cancelled';

export interface ApprovalItem extends ItemBase {
  kind: 'approval';
  toolName: string;
  summary: string;
  input: unknown;
  status: ApprovalStatus;
  decidedAt?: string;
  /** Approved by an "always allow" rule rather than by you. */
  autoAllowed?: boolean;
}

export interface NoticeItem extends ItemBase {
  kind: 'notice';
  level: 'info' | 'error';
  text: string;
}

export type DelegationStatus = 'running' | 'awaiting_input' | 'done' | 'error' | 'cancelled';

/** The orchestrator handed a task to a worker session (e.g. a local model). */
export interface DelegationItem extends ItemBase {
  kind: 'delegation';
  workerSessionId: string;
  workerLabel: string;
  task: string;
  status: DelegationStatus;
  /** How many times this worker was briefed (1 = first attempt). */
  round: number;
  /** Files the worker created or edited, newest round only. */
  filesChanged: string[];
  /** The worker's final message, newest round only. */
  result?: string;
}

export type TranscriptItem =
  | UserMessageItem
  | AssistantMessageItem
  | ToolCallItem
  | ApprovalItem
  | DelegationItem
  | NoticeItem;

export type TranscriptItemKind = TranscriptItem['kind'];

export interface SessionDetail {
  session: SessionSummary;
  items: TranscriptItem[];
}

// ---------------------------------------------------------------------------
// Events (server -> clients, over Server-Sent Events on GET /api/events)
// ---------------------------------------------------------------------------

export type RelayEvent =
  | { type: 'session.upsert'; session: SessionSummary }
  | { type: 'session.removed'; sessionId: string }
  | { type: 'item.upsert'; sessionId: string; item: TranscriptItem }
  /** Daily totals changed; refetch GET /api/usage if it's on screen. */
  | { type: 'usage.changed' }
  | { type: 'limits.changed'; limits: PlanLimits };

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

export type LimitStatus = 'allowed' | 'allowed_warning' | 'rejected';

/** One plan window, e.g. the 5-hour session limit or the weekly limit. */
export interface PlanLimitWindow {
  /** Claude's id, e.g. "five_hour", "seven_day", "seven_day_opus". */
  id: string;
  label: string;
  /** Percent used, 0-100, when Claude Code reported it. */
  utilization: number | null;
  /** ISO time the window resets. */
  resetsAt: string | null;
  /** Set when Claude Code warned or blocked on this window. */
  status?: LimitStatus;
}

export interface PlanLimits {
  /** Where the numbers came from: Claude Code's /usage data, or limit events seen in sessions. */
  source: 'usage' | 'events';
  updatedAt: string;
  /** "pro", "max", ... when known. */
  subscriptionType?: string | null;
  windows: PlanLimitWindow[];
  /** Why the numbers may be missing or stale. */
  note?: string;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface UsageDay {
  /** Local date on the Mac, YYYY-MM-DD. */
  date: string;
  /** Claude (API/plan) agents. */
  remote: UsageTotals;
  /** Local models. */
  local: UsageTotals;
}

export interface UsageReport {
  /** Oldest first, one entry per day (zeros included). */
  days: UsageDay[];
  limits: PlanLimits | null;
}

/** Every event on the wire carries a monotonically increasing sequence number. */
export type RelayEnvelope = RelayEvent & { seq: number };

// ---------------------------------------------------------------------------
// REST requests / responses
// ---------------------------------------------------------------------------

export interface BackendInfo {
  id: string;
  label: string;
  description: string;
  available: boolean;
  /** Why it isn't available, e.g. "claude CLI not found on PATH". */
  unavailableReason?: string;
  /** Runs on this Mac rather than a paid API. */
  isLocal: boolean;
  /** If set, sessions on this backend can delegate to this worker backend. */
  delegationWorker?: { id: string; label: string; available: boolean };
}

export interface ServerInfo {
  name: string;
  apiVersion: number;
  hostname: string;
  defaultWorkdir: string;
  /** Folders the server allows sessions to run in. */
  allowedWorkdirs: string[];
}

export interface CreateSessionRequest {
  backend: string;
  workdir?: string;
  title?: string;
  /** Optional first instruction, sent right after the session starts. */
  prompt?: string;
  /** Let this session hand routine tasks to its backend's delegation worker. */
  delegate?: boolean;
  /** Create the folder if it doesn't exist (it must still be inside an allowed folder). */
  createWorkdir?: boolean;
}

export interface SendMessageRequest {
  text: string;
}

export type ApprovalDecision = 'allow' | 'deny';

/**
 * When allowing, also allow similar requests for the rest of the session:
 * "command" = this Bash program (e.g. every simple `npm …` command), "tool" = everything from this tool.
 */
export type RememberScope = 'command' | 'tool';

export interface DecideApprovalRequest {
  decision: ApprovalDecision;
  remember?: RememberScope;
  /** Optional reason passed back to the agent when denying. */
  message?: string;
}

export interface ApiError {
  error: string;
  /** Machine-readable reason, e.g. "workdir_missing", so clients can offer a fix. */
  code?: string;
}
