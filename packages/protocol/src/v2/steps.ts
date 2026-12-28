/**
 * What each job step receives and must return. The relay validates step
 * outputs with these schemas; an output that doesn't parse counts as a failed
 * attempt, so a confused model can't push a job into a broken state.
 */
import { z } from 'zod';

export const STEP_KINDS = ['plan', 'implement', 'review'] as const;
export const StepKind = z.enum(STEP_KINDS);
export type StepKind = z.infer<typeof StepKind>;

/** One unit of work from the plan, small enough for the local model. */
export const Task = z.object({
  title: z.string().trim().min(1).max(200),
  detail: z.string().max(4000).default(''),
  files: z.array(z.string().min(1).max(500)).max(50).default([]),
});
export type Task = z.infer<typeof Task>;

// --- Inputs (relay -> daemon) ----------------------------------------------

export const PlanInput = z.object({
  kind: z.literal('plan'),
  prompt: z.string(),
  /** Set when you asked for changes to an earlier plan. */
  feedback: z.string().optional(),
  previousTasks: z.array(Task).optional(),
});

export const ImplementInput = z.object({
  kind: z.literal('implement'),
  prompt: z.string(),
  task: Task,
  /** 1-based position of `task` in the plan. */
  taskNumber: z.number().int().min(1),
  taskCount: z.number().int().min(1),
  /** Set when this step addresses review feedback instead of a plan task. */
  reworkNotes: z.string().optional(),
});

export const ReviewInput = z.object({
  kind: z.literal('review'),
  prompt: z.string(),
  tasks: z.array(Task),
});

export const StepInput = z.discriminatedUnion('kind', [PlanInput, ImplementInput, ReviewInput]);
export type StepInput = z.infer<typeof StepInput>;
export type PlanInput = z.infer<typeof PlanInput>;
export type ImplementInput = z.infer<typeof ImplementInput>;
export type ReviewInput = z.infer<typeof ReviewInput>;

// --- Outputs (daemon -> relay) ---------------------------------------------

export const PlanOutput = z.object({
  tasks: z.array(Task).min(1).max(20),
});
export type PlanOutput = z.infer<typeof PlanOutput>;

export const ImplementOutput = z.object({
  summary: z.string().max(4000).default(''),
});
export type ImplementOutput = z.infer<typeof ImplementOutput>;

export const ReviewOutput = z.discriminatedUnion('verdict', [
  z.object({ verdict: z.literal('approve'), summary: z.string().max(4000).default('') }),
  z.object({ verdict: z.literal('rework'), notes: z.string().trim().min(1).max(8000) }),
  z.object({ verdict: z.literal('reject'), reason: z.string().trim().min(1).max(4000) }),
]);
export type ReviewOutput = z.infer<typeof ReviewOutput>;
