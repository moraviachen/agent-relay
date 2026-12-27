/**
 * The relay's REST API and event stream, as seen by web clients.
 */
import { z } from 'zod';
import { Ulid } from './envelope.js';
import type { PlanOutput, StepInput, StepKind } from './steps.js';

export const JOB_STATES = [
  'queued', //          waiting for its plan step to start
  'planning',
  'implementing',
  'reviewing',
  'needs_approval', //  an agent is waiting for you to allow or deny a tool
  'done',
  'failed',
  'cancelled',
] as const;
export type JobState = (typeof JOB_STATES)[number];
export const TERMINAL_JOB_STATES: readonly JobState[] = ['done', 'failed', 'cancelled'];

export const STEP_STATES = ['queued', 'leased', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type StepState = (typeof STEP_STATES)[number];

// --- Request bodies ----------------------------------------------------------

export const CreateProjectBody = z.object({
  name: z.string().trim().min(1).max(100),
  /** Folder on the Mac. The daemon checks it against its own allow-list. */
  path: z.string().trim().min(1).max(1000),
});
export type CreateProjectBody = z.infer<typeof CreateProjectBody>;

export const CreateJobBody = z.object({
  projectId: Ulid,
  prompt: z.string().trim().min(1).max(20_000),
});
export type CreateJobBody = z.infer<typeof CreateJobBody>;

export const ListJobsQuery = z.object({
  state: z.enum(JOB_STATES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// --- Views -------------------------------------------------------------------

export interface ProjectView {
  id: string;
  name: string;
  path: string;
  deviceId: string | null;
  createdAt: number;
}

export interface StepView {
  id: string;
  jobId: string;
  /** Order within the job, from 1. */
  seq: number;
  kind: StepKind;
  state: StepState;
  /** Increases every time the step is handed to a device; results must quote it. */
  attempt: number;
  maxAttempts: number;
  input: StepInput;
  output: unknown;
  error: string | null;
  leaseDeviceId: string | null;
  leaseExpiresAt: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface JobView {
  id: string;
  projectId: string;
  prompt: string;
  state: JobState;
  /** While `needs_approval`, the state to return to. */
  pausedFrom: JobState | null;
  reworkCount: number;
  plan: PlanOutput | null;
  /** 0-based index of the plan task being implemented. */
  taskIndex: number;
  error: string | null;
  /** Increases on every change. */
  version: number;
  createdAt: number;
  updatedAt: number;
}

export interface JobDetail extends JobView {
  steps: StepView[];
}

/** One row of the relay's append-only event log, streamed over SSE. */
export type RelayEventV2 =
  | { seq: number; type: 'job.upsert'; at: number; actor: string; job: JobView }
  | { seq: number; type: 'step.upsert'; at: number; actor: string; step: StepView };
