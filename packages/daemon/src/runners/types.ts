import type { AssignedStep, UsageReport } from '@relay/protocol/v2';

/**
 * Does one step's work and resolves with its output (validated by the relay),
 * or rejects to fail the attempt. Must stop promptly when `signal` aborts:
 * that means the step was cancelled or handed to someone else.
 */
export interface StepRunner {
  run(step: AssignedStep, signal: AbortSignal): Promise<unknown>;
  /** Tokens the attempt used, reported with its result (read once). */
  takeUsage?(step: AssignedStep): UsageReport | undefined;
}
