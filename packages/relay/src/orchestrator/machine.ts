/**
 * The job state machine, as pure functions: `decide(job, input)` returns the
 * job's next state plus the commands to carry out, or a refusal. No database,
 * no clock, no I/O, so every transition is unit-testable.
 *
 *   queued -> planning -> plan_review -> implementing (one step per plan task) -> reviewing -> done
 *      ^                       |                ^                                    |
 *      +--- changes requested -+                +------- rework (at most 2) ---------+
 *
 * plan_review waits for you to approve the plan (optionally edited) or ask for
 * changes; autopilot jobs skip it and start implementing straight away.
 *
 * Any active state can pause in needs_approval and resume; any non-terminal
 * state can be cancelled; a step that fails its last attempt fails the job.
 */
import {
  ImplementOutput,
  PlanOutput,
  ReviewOutput,
  TERMINAL_JOB_STATES,
  type ImplementInput,
  type JobState,
  type Task,
  type StepInput,
  type StepKind,
} from '@relay/protocol/v2';

export const MAX_REWORKS = 2;
export const MAX_ATTEMPTS = 3;

/** The parts of a job the machine reads and writes. */
export interface JobSnapshot {
  state: JobState;
  pausedFrom: JobState | null;
  autopilot: boolean;
  reworkCount: number;
  plan: PlanOutput | null;
  taskIndex: number;
  error: string | null;
  prompt: string;
}

export type JobInput =
  | { type: 'step_started'; kind: StepKind }
  | { type: 'step_succeeded'; kind: StepKind; input: StepInput; output: unknown; attempt: number; maxAttempts: number }
  | { type: 'step_failed'; kind: StepKind; error: string; attempt: number; maxAttempts: number }
  | { type: 'approval_requested' }
  | { type: 'approval_resolved' }
  | { type: 'plan_approved'; tasks?: Task[] }
  | { type: 'plan_changes_requested'; feedback: string }
  | { type: 'cancel' };

export type Command =
  /** Add a new step to the job, queued. */
  | { type: 'enqueue_step'; kind: StepKind; input: StepInput }
  /** Put the step this input was about back in the queue for another attempt. */
  | { type: 'retry_step'; error: string }
  /** Mark the step this input was about as failed for good. */
  | { type: 'fail_step'; error: string }
  /** Cancel every queued, leased or running step of the job. */
  | { type: 'cancel_open_steps' };

export type Decision =
  | { ok: true; next: JobSnapshot; commands: Command[] }
  | { ok: false; reason: string };

const PHASE: Record<StepKind, JobState> = { plan: 'planning', implement: 'implementing', review: 'reviewing' };
const ACTIVE: readonly JobState[] = ['planning', 'implementing', 'reviewing'];

export function isTerminal(state: JobState): boolean {
  return TERMINAL_JOB_STATES.includes(state);
}

/** A new job: queued, with its plan step. */
export function createJob(prompt: string, autopilot = false): { next: JobSnapshot; commands: Command[] } {
  return {
    next: { state: 'queued', pausedFrom: null, autopilot, reworkCount: 0, plan: null, taskIndex: 0, error: null, prompt },
    commands: [{ type: 'enqueue_step', kind: 'plan', input: { kind: 'plan', prompt } }],
  };
}

export function decide(job: JobSnapshot, input: JobInput): Decision {
  if (isTerminal(job.state)) return refuse(`job is already ${job.state}`);

  switch (input.type) {
    case 'cancel':
      return ok({ ...job, state: 'cancelled', pausedFrom: null }, [{ type: 'cancel_open_steps' }]);

    case 'approval_requested':
      if (!ACTIVE.includes(job.state)) return refuse(`can't wait for approval while ${job.state}`);
      return ok({ ...job, state: 'needs_approval', pausedFrom: job.state }, []);

    case 'approval_resolved':
      if (job.state !== 'needs_approval' || !job.pausedFrom) return refuse('no approval is pending');
      return ok({ ...job, state: job.pausedFrom, pausedFrom: null }, []);

    case 'plan_approved': {
      if (job.state !== 'plan_review' || !job.plan) return refuse('no plan is waiting for approval');
      const parsed = input.tasks ? PlanOutput.safeParse({ tasks: input.tasks }) : { success: true as const, data: job.plan };
      if (!parsed.success) return refuse(`the edited plan is invalid: ${summarize(parsed.error)}`);
      return ok({ ...job, state: 'implementing', plan: parsed.data, taskIndex: 0 }, [implementTask(job.prompt, parsed.data, 0)]);
    }

    case 'plan_changes_requested':
      if (job.state !== 'plan_review') return refuse('no plan is waiting for approval');
      return ok({ ...job, state: 'queued', plan: null, taskIndex: 0 }, [
        {
          type: 'enqueue_step',
          kind: 'plan',
          input: { kind: 'plan', prompt: job.prompt, feedback: input.feedback, previousTasks: job.plan?.tasks },
        },
      ]);

    case 'step_started': {
      const phase = PHASE[input.kind];
      if (job.state === 'queued' && input.kind === 'plan') return ok({ ...job, state: 'planning' }, []);
      if (job.state === phase) return ok(job, []);
      return refuse(`a ${input.kind} step can't start while the job is ${job.state}`);
    }

    case 'step_failed': {
      if (!stepBelongs(job, input.kind)) return refuse(`a ${input.kind} step can't fail while the job is ${job.state}`);
      return failAttempt(job, input.kind, input.error, input.attempt, input.maxAttempts);
    }

    case 'step_succeeded': {
      if (job.state !== PHASE[input.kind]) {
        return refuse(`a ${input.kind} step can't finish while the job is ${job.state}`);
      }
      const retry = (error: string) => failAttempt(job, input.kind, error, input.attempt, input.maxAttempts);
      switch (input.kind) {
        case 'plan':
          return afterPlan(job, input.output, retry);
        case 'implement':
          return input.input.kind === 'implement'
            ? afterImplement(job, input.input, input.output, retry)
            : refuse('implement step has the wrong input');
        case 'review':
          return afterReview(job, input.output, retry);
      }
    }
  }
}

// ---------------------------------------------------------------------------

function afterPlan(job: JobSnapshot, output: unknown, retry: (error: string) => Decision): Decision {
  const parsed = PlanOutput.safeParse(output);
  if (!parsed.success) return retry(`plan output is invalid: ${summarize(parsed.error)}`);
  const plan = parsed.data;
  if (!job.autopilot) return ok({ ...job, state: 'plan_review', plan, taskIndex: 0 }, []);
  return ok({ ...job, state: 'implementing', plan, taskIndex: 0 }, [implementTask(job.prompt, plan, 0)]);
}

function afterImplement(
  job: JobSnapshot,
  input: ImplementInput,
  output: unknown,
  retry: (error: string) => Decision,
): Decision {
  const parsed = ImplementOutput.safeParse(output);
  if (!parsed.success) return retry(`implement output is invalid: ${summarize(parsed.error)}`);
  if (!job.plan) return refuse('job has no plan');
  const next = job.taskIndex + 1;
  if (input.reworkNotes === undefined && next < job.plan.tasks.length) {
    return ok({ ...job, taskIndex: next }, [implementTask(job.prompt, job.plan, next)]);
  }
  return ok({ ...job, state: 'reviewing' }, [
    { type: 'enqueue_step', kind: 'review', input: { kind: 'review', prompt: job.prompt, tasks: job.plan.tasks } },
  ]);
}

function afterReview(job: JobSnapshot, output: unknown, retry: (error: string) => Decision): Decision {
  const parsed = ReviewOutput.safeParse(output);
  if (!parsed.success) return retry(`review output is invalid: ${summarize(parsed.error)}`);
  const review = parsed.data;
  switch (review.verdict) {
    case 'approve':
      return ok({ ...job, state: 'done' }, []);
    case 'reject':
      return ok({ ...job, state: 'failed', error: `rejected in review: ${review.reason}` }, []);
    case 'rework':
      if (job.reworkCount >= MAX_REWORKS) {
        return ok({ ...job, state: 'failed', error: `still needs rework after ${MAX_REWORKS} rounds: ${review.notes}` }, []);
      }
      return ok({ ...job, state: 'implementing', reworkCount: job.reworkCount + 1 }, [
        {
          type: 'enqueue_step',
          kind: 'implement',
          input: {
            kind: 'implement',
            prompt: job.prompt,
            task: { title: 'Address the review notes', detail: review.notes, files: [] },
            taskNumber: 1,
            taskCount: 1,
            reworkNotes: review.notes,
          },
        },
      ]);
  }
}

/** One attempt failed: retry if attempts remain, otherwise fail the step and the job. */
function failAttempt(job: JobSnapshot, kind: StepKind, error: string, attempt: number, maxAttempts: number): Decision {
  // A step that fails while waiting for approval takes its question with it.
  const resumed: JobSnapshot =
    job.state === 'needs_approval' ? { ...job, state: job.pausedFrom ?? PHASE[kind], pausedFrom: null } : job;
  if (attempt < maxAttempts) return ok(resumed, [{ type: 'retry_step', error }]);
  return ok({ ...resumed, state: 'failed', pausedFrom: null, error: `${kind} step failed ${attempt} times: ${error}` }, [
    { type: 'fail_step', error },
    { type: 'cancel_open_steps' },
  ]);
}

function stepBelongs(job: JobSnapshot, kind: StepKind): boolean {
  const phase = PHASE[kind];
  return (
    job.state === phase ||
    (job.state === 'queued' && kind === 'plan') ||
    (job.state === 'needs_approval' && job.pausedFrom === phase)
  );
}

function implementTask(prompt: string, plan: PlanOutput, index: number): Command {
  return {
    type: 'enqueue_step',
    kind: 'implement',
    input: { kind: 'implement', prompt, task: plan.tasks[index]!, taskNumber: index + 1, taskCount: plan.tasks.length },
  };
}

function summarize(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

function ok(next: JobSnapshot, commands: Command[]): Decision {
  return { ok: true, next, commands };
}

function refuse(reason: string): Decision {
  return { ok: false, reason };
}
