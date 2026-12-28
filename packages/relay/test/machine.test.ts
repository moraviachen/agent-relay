import { JOB_STATES, type JobState, type StepInput } from '@relay/protocol/v2';
import { describe, expect, it } from 'vitest';
import {
  createJob,
  decide,
  MAX_ATTEMPTS,
  MAX_REWORKS,
  type Command,
  type JobInput,
  type JobSnapshot,
} from '../src/orchestrator/machine.js';

const PLAN = {
  tasks: [
    { title: 'Add the model', detail: 'cats table', files: ['src/db.ts'] },
    { title: 'Add the route', detail: '', files: [] },
  ],
};

/** Applies inputs in order, failing the test on any refusal. Returns the last snapshot and its commands. */
function run(job: JobSnapshot, ...inputs: JobInput[]): { job: JobSnapshot; commands: Command[] } {
  let commands: Command[] = [];
  for (const input of inputs) {
    const decision = decide(job, input);
    if (!decision.ok) throw new Error(`refused ${input.type}: ${decision.reason}`);
    job = decision.next;
    commands = decision.commands;
  }
  return { job, commands };
}

const started = (kind: 'plan' | 'implement' | 'review'): JobInput => ({ type: 'step_started', kind });
const succeeded = (kind: 'plan' | 'implement' | 'review', input: StepInput, output: unknown, attempt = 1): JobInput => ({
  type: 'step_succeeded',
  kind,
  input,
  output,
  attempt,
  maxAttempts: MAX_ATTEMPTS,
});
const failed = (kind: 'plan' | 'implement' | 'review', attempt: number): JobInput => ({
  type: 'step_failed',
  kind,
  error: 'boom',
  attempt,
  maxAttempts: MAX_ATTEMPTS,
});

const planInput: StepInput = { kind: 'plan', prompt: 'Build it' };
const taskInput = (n: number): StepInput => ({
  kind: 'implement',
  prompt: 'Build it',
  task: { ...PLAN.tasks[n - 1]! },
  taskNumber: n,
  taskCount: 2,
});
const reviewInput: StepInput = { kind: 'review', prompt: 'Build it', tasks: PLAN.tasks };
const reworkInput = (notes: string): StepInput => ({
  kind: 'implement',
  prompt: 'Build it',
  task: { title: 'Address the review notes', detail: notes, files: [] },
  taskNumber: 1,
  taskCount: 1,
  reworkNotes: notes,
});

/** A job that has planned and implemented both tasks, now in review. */
function inReview(): JobSnapshot {
  return run(
    createJob('Build it', true).next,
    started('plan'),
    succeeded('plan', planInput, PLAN),
    started('implement'),
    succeeded('implement', taskInput(1), { summary: 'model added' }),
    started('implement'),
    succeeded('implement', taskInput(2), {}),
  ).job;
}

describe('job state machine', () => {
  it('creates a queued job with a plan step', () => {
    const { next, commands } = createJob('Build it');
    expect(next.state).toBe('queued');
    expect(commands).toEqual([{ type: 'enqueue_step', kind: 'plan', input: planInput }]);
  });

  it('runs plan, one implement step per task, then review, then done', () => {
    let job = createJob('Build it', true).next;

    let step = run(job, started('plan'));
    expect(step.job.state).toBe('planning');

    step = run(step.job, succeeded('plan', planInput, PLAN));
    expect(step.job).toMatchObject({ state: 'implementing', taskIndex: 0, plan: { tasks: [{ title: 'Add the model' }, { title: 'Add the route' }] } });
    expect(step.commands).toEqual([{ type: 'enqueue_step', kind: 'implement', input: taskInput(1) }]);

    step = run(step.job, started('implement'), succeeded('implement', taskInput(1), { summary: 'ok' }));
    expect(step.job).toMatchObject({ state: 'implementing', taskIndex: 1 });
    expect(step.commands).toEqual([{ type: 'enqueue_step', kind: 'implement', input: taskInput(2) }]);

    step = run(step.job, started('implement'), succeeded('implement', taskInput(2), {}));
    expect(step.job.state).toBe('reviewing');
    expect(step.commands).toEqual([{ type: 'enqueue_step', kind: 'review', input: reviewInput }]);

    job = run(step.job, started('review'), succeeded('review', reviewInput, { verdict: 'approve' })).job;
    expect(job.state).toBe('done');
  });

  it('retries a step whose output is invalid, and fails the job on the last attempt', () => {
    const planning = run(createJob('Build it', true).next, started('plan')).job;

    const first = decide(planning, succeeded('plan', planInput, { tasks: [] }, 1));
    expect(first).toMatchObject({ ok: true, next: { state: 'planning' }, commands: [{ type: 'retry_step' }] });

    const last = decide(planning, succeeded('plan', planInput, { tasks: 'nope' }, MAX_ATTEMPTS));
    expect(last.ok).toBe(true);
    if (!last.ok) return;
    expect(last.next.state).toBe('failed');
    expect(last.next.error).toContain(`plan step failed ${MAX_ATTEMPTS} times`);
    expect(last.commands.map((c) => c.type)).toEqual(['fail_step', 'cancel_open_steps']);
  });

  it('retries failed attempts until the limit', () => {
    const implementing = run(createJob('Build it', true).next, started('plan'), succeeded('plan', planInput, PLAN)).job;
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      expect(run(implementing, failed('implement', attempt)).commands).toEqual([{ type: 'retry_step', error: 'boom' }]);
    }
    const last = run(implementing, failed('implement', MAX_ATTEMPTS));
    expect(last.job.state).toBe('failed');
  });

  it('lets a plan step fail before it ever started (lease expired)', () => {
    const queued = createJob('Build it', true).next;
    expect(run(queued, failed('plan', 1))).toMatchObject({ job: { state: 'queued' }, commands: [{ type: 'retry_step' }] });
  });

  it(`reworks at most ${MAX_REWORKS} times`, () => {
    let job = inReview();
    for (let round = 1; round <= MAX_REWORKS; round++) {
      const rework = run(job, started('review'), succeeded('review', reviewInput, { verdict: 'rework', notes: `fix ${round}` }));
      expect(rework.job).toMatchObject({ state: 'implementing', reworkCount: round });
      expect(rework.commands).toEqual([{ type: 'enqueue_step', kind: 'implement', input: reworkInput(`fix ${round}`) }]);

      // A rework step goes straight back to review, not to the next plan task.
      const back = run(rework.job, started('implement'), succeeded('implement', reworkInput(`fix ${round}`), {}));
      expect(back.job.state).toBe('reviewing');
      expect(back.commands).toEqual([{ type: 'enqueue_step', kind: 'review', input: reviewInput }]);
      job = back.job;
    }
    const tooMany = run(job, started('review'), succeeded('review', reviewInput, { verdict: 'rework', notes: 'again' }));
    expect(tooMany.job.state).toBe('failed');
    expect(tooMany.job.error).toContain('still needs rework');
  });

  it('fails the job when review rejects it', () => {
    const rejected = run(inReview(), started('review'), succeeded('review', reviewInput, { verdict: 'reject', reason: 'wrong idea' }));
    expect(rejected.job).toMatchObject({ state: 'failed', error: 'rejected in review: wrong idea' });
  });

  it('pauses for approval and resumes where it was', () => {
    const implementing = run(createJob('Build it', true).next, started('plan'), succeeded('plan', planInput, PLAN)).job;
    const waiting = run(implementing, { type: 'approval_requested' }).job;
    expect(waiting).toMatchObject({ state: 'needs_approval', pausedFrom: 'implementing' });
    expect(decide(waiting, succeeded('implement', taskInput(1), {})).ok).toBe(false);
    expect(run(waiting, { type: 'approval_resolved' }).job).toMatchObject({ state: 'implementing', pausedFrom: null });
    // A step that fails while waiting drops the question and is retried.
    expect(run(waiting, failed('implement', 1))).toMatchObject({
      job: { state: 'implementing', pausedFrom: null },
      commands: [{ type: 'retry_step' }],
    });
  });

  it('cancels from every non-terminal state', () => {
    for (const state of ['queued', 'planning', 'implementing', 'reviewing', 'needs_approval'] as const) {
      const job = { ...createJob('x').next, state, pausedFrom: state === 'needs_approval' ? ('reviewing' as JobState) : null };
      expect(run(job, { type: 'cancel' })).toMatchObject({ job: { state: 'cancelled' }, commands: [{ type: 'cancel_open_steps' }] });
    }
  });

  describe('refuses', () => {
    const base = createJob('Build it', true).next;
    const cases: Array<[string, JobSnapshot, JobInput]> = [
      ['an implement step starting while planning', { ...base, state: 'planning' }, started('implement')],
      ['a review step starting while queued', base, started('review')],
      ['a plan result while implementing', { ...base, state: 'implementing', plan: PLAN }, succeeded('plan', planInput, PLAN)],
      ['a plan result before the step started', base, succeeded('plan', planInput, PLAN)],
      ['a review failure while planning', { ...base, state: 'planning' }, failed('review', 1)],
      ['an approval request while queued', base, { type: 'approval_requested' }],
      ['an approval answer with nothing pending', { ...base, state: 'implementing' }, { type: 'approval_resolved' }],
    ];
    it.each(cases)('%s', (_name, job, input) => {
      expect(decide(job, input).ok).toBe(false);
    });

    const everything: JobInput[] = [
      { type: 'cancel' },
      { type: 'approval_requested' },
      { type: 'approval_resolved' },
      started('plan'),
      succeeded('review', reviewInput, { verdict: 'approve' }),
      failed('implement', 1),
    ];
    it.each(['done', 'failed', 'cancelled'] as const)('anything once the job is %s', (state) => {
      for (const input of everything) expect(decide({ ...base, state }, input).ok).toBe(false);
    });
  });

  it('knows every job state', () => {
    expect(JOB_STATES).toHaveLength(9);
  });

  describe('plan review (the default)', () => {
    const planned = () => run(createJob('Build it').next, started('plan'), succeeded('plan', planInput, PLAN));

    it('stops after planning until the plan is approved', () => {
      const { job, commands } = planned();
      expect(job).toMatchObject({ state: 'plan_review', autopilot: false, plan: { tasks: [{ title: 'Add the model' }, { title: 'Add the route' }] } });
      expect(commands).toEqual([]);

      const approved = run(job, { type: 'plan_approved' });
      expect(approved.job.state).toBe('implementing');
      expect(approved.commands).toEqual([{ type: 'enqueue_step', kind: 'implement', input: taskInput(1) }]);
    });

    it('takes your edits to the tasks', () => {
      const approved = run(planned().job, { type: 'plan_approved', tasks: [{ title: 'Just one thing', detail: '', files: [] }] });
      expect(approved.job.plan?.tasks).toHaveLength(1);
      expect(approved.commands).toEqual([
        {
          type: 'enqueue_step',
          kind: 'implement',
          input: { kind: 'implement', prompt: 'Build it', task: { title: 'Just one thing', detail: '', files: [] }, taskNumber: 1, taskCount: 1 },
        },
      ]);
      expect(decide(planned().job, { type: 'plan_approved', tasks: [] }).ok).toBe(false);
    });

    it('plans again with your feedback', () => {
      const again = run(planned().job, { type: 'plan_changes_requested', feedback: 'Use SQLite' });
      expect(again.job).toMatchObject({ state: 'queued', plan: null });
      expect(again.commands).toEqual([
        {
          type: 'enqueue_step',
          kind: 'plan',
          input: { kind: 'plan', prompt: 'Build it', feedback: 'Use SQLite', previousTasks: PLAN.tasks.map((t) => ({ ...t })) },
        },
      ]);
      // The new plan goes back to review.
      expect(run(again.job, started('plan'), succeeded('plan', planInput, PLAN)).job.state).toBe('plan_review');
    });

    it('refuses plan answers at the wrong time, and can be cancelled while waiting', () => {
      const implementing = run(createJob('Build it', true).next, started('plan'), succeeded('plan', planInput, PLAN)).job;
      expect(decide(implementing, { type: 'plan_approved' }).ok).toBe(false);
      expect(decide(implementing, { type: 'plan_changes_requested', feedback: 'x' }).ok).toBe(false);
      expect(run(planned().job, { type: 'cancel' }).job.state).toBe('cancelled');
    });
  });
});
