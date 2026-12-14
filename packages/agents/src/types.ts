import type { ApprovalDecision } from '@relay/protocol';

/**
 * The contract every agent backend implements (Claude Code, a mock, and later
 * Codex, Copilot CLI, a local model...). Backends know nothing about HTTP,
 * transcripts or clients: they turn instructions into a stream of
 * `BackendEvent`s, and `Session` turns those into protocol state.
 */
export interface AgentBackend {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** Runs on this Mac rather than a paid API. */
  readonly isLocal: boolean;
  /** Can be given the relay's delegation tools (MCP) when it starts. */
  readonly supportsDelegation: boolean;
  checkAvailability(): Promise<{ available: boolean; reason?: string }>;
  start(options: BackendStartOptions, emit: (event: BackendEvent) => void): AgentProcess;
}

export interface BackendStartOptions {
  workdir: string;
  /** Backend-native id from a previous `ready` event, to continue a conversation. */
  resumeId?: string;
  /** Give the agent an MCP server's tools (v1: the relay's delegation tools). Only if `supportsDelegation`. */
  delegation?: DelegationAccess;
}

export interface DelegationAccess {
  /** MCP endpoint for this session, e.g. http://127.0.0.1:8765/mcp/<session id> */
  mcpUrl: string;
  /** Per-session secret for that endpoint (not the main relay token). */
  secret: string;
  /** Name the MCP server is registered under; its tools appear as mcp__<serverName>__<tool>. */
  serverName: string;
  /** Tools from that server the agent may use without asking. */
  allowedTools: string[];
  /** Appended to the agent's system prompt (when to use the tools). */
  systemPrompt: string;
}

/** A running agent conversation. */
export interface AgentProcess {
  send(text: string): void;
  decide(requestId: string, decision: ApprovalDecision, message?: string): void;
  /** Stop the current turn but keep the conversation. */
  interrupt(): void;
  /** End the conversation and release resources. */
  stop(): Promise<void>;
}

/** Subset of Claude Code's SDKRateLimitInfo that Relay uses. */
export interface RateLimitInfo {
  status: 'allowed' | 'allowed_warning' | 'rejected';
  /** Unix seconds. */
  resetsAt?: number;
  rateLimitType?: string;
  /** Percent used, 0-100 (some versions send 0-1). */
  utilization?: number;
}

export type BackendEvent =
  /** The agent is up. `resumeId` lets a later process continue this conversation. */
  | { type: 'ready'; resumeId?: string }
  | { type: 'turn.started' }
  /** Streaming text. `messageId` groups deltas into one assistant message. */
  | { type: 'text.delta'; messageId: string; text: string }
  /** Authoritative full text for a message (replaces any streamed text). */
  | { type: 'text.done'; messageId: string; text: string }
  | { type: 'tool.started'; toolUseId: string; toolName: string; input: unknown }
  | { type: 'tool.finished'; toolUseId: string; ok: boolean; output?: string }
  | { type: 'approval.requested'; requestId: string; toolName: string; input: unknown }
  | { type: 'approval.cancelled'; requestId: string }
  | { type: 'turn.finished'; ok: boolean; error?: string }
  | { type: 'notice'; level: 'info' | 'error'; text: string }
  /** Tokens (and estimated API cost) used since the last usage event. */
  | { type: 'usage'; inputTokens: number; outputTokens: number; costUsd: number }
  /** Claude Code reported a plan rate-limit state (claude.ai subscriptions). */
  | { type: 'rateLimit'; info: RateLimitInfo }
  /** The process ended. The session can start a new one with `resumeId`. */
  | { type: 'exited'; code: number | null; error?: string };
