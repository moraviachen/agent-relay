import type { AssignedStep, ChatTurn, UsageReport } from '@relay/protocol/v2';
import type { ToolRequest } from '../converse.js';

/** What the daemon offers a running step. */
export interface StepContext {
  /** Ask you on your phone; resolves with your answer (or a denial on timeout or cancel). */
  ask(request: ToolRequest): Promise<{ allow: boolean; message?: string }>;
}

/**
 * Does one step's work and resolves with its output (validated by the relay),
 * or rejects to fail the attempt. Must stop promptly when `signal` aborts:
 * that means the step was cancelled or handed to someone else.
 */
export interface StepRunner {
  run(step: AssignedStep, signal: AbortSignal, context?: StepContext): Promise<unknown>;
  /** Tokens the attempt used, reported with its result (read once). */
  takeUsage?(step: AssignedStep): UsageReport | undefined;
}

export interface ChatReply {
  text: string;
  /** To continue the same conversation next turn. */
  resumeId?: string;
  usage?: UsageReport;
}

/**
 * Writes one chat reply: no project, no tools. Calls `onText` with the reply
 * so far as it's written. Must stop promptly when `signal` aborts.
 */
export interface ChatRunner {
  reply(turn: ChatTurn, signal: AbortSignal, onText: (textSoFar: string) => void): Promise<ChatReply>;
}
