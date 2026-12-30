/**
 * The relay's REST API and event stream, as seen by web clients.
 */
import { z } from 'zod';
import { AgentChoice, type RoleChoices } from './agents.js';
import { Ulid } from './envelope.js';
import { Task, type PlanOutput, type StepInput, type StepKind } from './steps.js';

export const JOB_STATES = [
  'queued', //          waiting for its plan step to start
  'planning',
  'plan_review', //     the plan is ready and waits for you to approve or change it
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
  /** The machine it lives on. Omitted: any machine may take its jobs. */
  deviceId: Ulid.optional(),
});
export type CreateProjectBody = z.infer<typeof CreateProjectBody>;

export const CreateJobBody = z.object({
  projectId: Ulid,
  prompt: z.string().trim().min(1).max(20_000),
  /** Skip plan review: implement as soon as the plan is ready. */
  autopilot: z.boolean().default(false),
  /** Agents for this job only; roles left out use the machine's settings. */
  agents: z.object({ planner: AgentChoice, implementer: AgentChoice, reviewer: AgentChoice }).partial().optional(),
});
export type CreateJobBody = z.infer<typeof CreateJobBody>;

/** Approve the plan, optionally with your edits to its tasks. */
export const ApprovePlanBody = z.object({
  tasks: z.array(Task).min(1).max(20).optional(),
});
export type ApprovePlanBody = z.infer<typeof ApprovePlanBody>;

/** Your answer to an agent's tool request. */
export const DecideApprovalBody = z.object({
  decision: z.enum(['allow', 'deny']),
  /** Told to the agent with a denial, e.g. "use npm run test:unit instead". */
  message: z.string().trim().max(1000).optional(),
});
export type DecideApprovalBody = z.infer<typeof DecideApprovalBody>;

/** Send the plan back to Claude with what to change. */
export const RequestPlanChangesBody = z.object({
  feedback: z.string().trim().min(1).max(8000),
});
export type RequestPlanChangesBody = z.infer<typeof RequestPlanChangesBody>;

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
  /** The agent and model this step was given (protocol 2), null before it ran or with older relays. */
  agent: string | null;
  model: string | null;
  /** Increases every time the step is handed to a device; results must quote it. */
  attempt: number;
  maxAttempts: number;
  input: StepInput;
  output: unknown;
  error: string | null;
  /** Tokens and estimated cost of every attempt so far. */
  usage: StepUsage | null;
  /** Waiting to retry until then (Claude's usage limit was reached). */
  notBefore: number | null;
  leaseDeviceId: string | null;
  leaseExpiresAt: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface StepUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface JobView {
  id: string;
  projectId: string;
  prompt: string;
  state: JobState;
  /** false: the job stops at plan_review until you approve the plan. */
  autopilot: boolean;
  /** The agents chosen for each role when the job was created. */
  agents: RoleChoices | null;
  /** Git branch on the Mac that collects the job's commits. */
  branch: string;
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

export interface ApprovalView {
  id: string;
  jobId: string;
  stepId: string;
  attempt: number;
  tool: string;
  input: unknown;
  /** Why the Mac's rules asked you. */
  reason: string;
  /** null while waiting for your answer. */
  decision: 'allow' | 'deny' | null;
  /** Your message to the agent, or why it was denied without you (timeout, step ended). */
  note: string | null;
  decidedBy: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface JobDetail extends JobView {
  steps: StepView[];
  approvals: ApprovalView[];
  projectPath: string;
  /** Once done: the command that merges the work into your current branch. */
  mergeCommand: string | null;
}

/** One row of the relay's append-only event log, streamed over SSE. */
export type RelayEventV2 =
  | { seq: number; type: 'job.upsert'; at: number; actor: string; job: JobView }
  | { seq: number; type: 'step.upsert'; at: number; actor: string; step: StepView }
  | { seq: number; type: 'approval.upsert'; at: number; actor: string; approval: ApprovalView }
  | { seq: number; type: 'chat.upsert'; at: number; actor: string; chat: ChatView }
  | { seq: number; type: 'chat.message.upsert'; at: number; actor: string; message: ChatMessageView }
  /**
   * The reply so far, while a machine writes it. Live only: never stored, has no
   * seq of its own (it carries the latest one), and a reconnecting client just
   * waits for the next one. `text` is the whole reply so far, not a delta.
   */
  | { seq: number; type: 'chat.message.progress'; at: number; actor: string; chatId: string; messageId: string; text: string };

// --- Chats: a conversation with one agent on one machine, no project ---------------

export const CreateChatBody = z.object({
  /** The machine it runs on. Omitted: the only one you have. */
  deviceId: Ulid.optional(),
  agent: AgentChoice,
  text: z.string().trim().min(1).max(50_000),
});
export type CreateChatBody = z.infer<typeof CreateChatBody>;

export const SendChatBody = z.object({ text: z.string().trim().min(1).max(50_000) });

export interface ChatView {
  id: string;
  deviceId: string | null;
  agent: string;
  model: string | null;
  /** From the first message. */
  title: string;
  /** A reply is queued or being written. */
  busy: boolean;
  /** Deleted (only ever seen in the event that deletes it). */
  deleted: boolean;
  createdAt: number;
  updatedAt: number;
}

export type ChatMessageState = 'done' | 'queued' | 'running' | 'failed' | 'cancelled';

export interface ChatMessageView {
  id: string;
  chatId: string;
  seq: number;
  role: 'user' | 'assistant';
  text: string;
  state: ChatMessageState;
  error: string | null;
  usage: StepUsage | null;
  createdAt: number;
  updatedAt: number;
}

export interface ChatDetail extends ChatView {
  messages: ChatMessageView[];
}

