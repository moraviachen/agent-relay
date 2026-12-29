import type { ApprovalView, JobDetail, JobView, RelayEventV2, StepView } from '@relay/protocol/v2';
import { describe, expect, it } from 'vitest';
import { approvalsOf, initialState, jobList, reduce, stepsOf, tone, type V2State } from './state';

const job = (over: Partial<JobView> = {}): JobView => ({
  id: 'J1',
  projectId: 'P1',
  prompt: 'Add a health route',
  state: 'planning',
  autopilot: false,
  agents: null,
  branch: 'relay/abc',
  pausedFrom: null,
  reworkCount: 0,
  plan: null,
  taskIndex: 0,
  error: null,
  version: 1,
  createdAt: 1000,
  updatedAt: 1000,
  ...over,
});

const step = (over: Partial<StepView> = {}): StepView => ({
  id: 'S1',
  jobId: 'J1',
  seq: 1,
  kind: 'plan',
  state: 'running',
  agent: 'claude-code',
  model: null,
  attempt: 1,
  maxAttempts: 3,
  input: { kind: 'plan', prompt: 'Add a health route' },
  output: null,
  error: null,
  usage: null,
  notBefore: null,
  leaseDeviceId: 'D1',
  leaseExpiresAt: null,
  createdAt: 1000,
  startedAt: 1000,
  finishedAt: null,
  ...over,
});

const approval = (over: Partial<ApprovalView> = {}): ApprovalView => ({
  id: 'A1',
  jobId: 'J1',
  stepId: 'S1',
  attempt: 1,
  tool: 'Bash',
  input: { command: 'npm test' },
  reason: 'Not on the review list',
  decision: null,
  note: null,
  decidedBy: null,
  createdAt: 2000,
  decidedAt: null,
  ...over,
});

type EventBody = RelayEventV2 extends infer E ? (E extends RelayEventV2 ? Omit<E, 'seq' | 'at' | 'actor'> : never) : never;
const event = (e: EventBody, seq = 1) => ({ type: 'event', event: { seq, at: 0, actor: 'test', ...e } as RelayEventV2 }) as const;

describe('v2 state', () => {
  it('applies job upserts and ignores older versions', () => {
    let state = reduce(initialState, event({ type: 'job.upsert', job: job({ version: 2, state: 'plan_review' }) }));
    state = reduce(state, { type: 'jobs', jobs: [job({ version: 1 })] });
    expect(state.jobs.J1!.state).toBe('plan_review');
    state = reduce(state, event({ type: 'job.upsert', job: job({ version: 3, state: 'implementing' }) }, 2));
    expect(state.jobs.J1!.state).toBe('implementing');
  });

  it('lists newest jobs first', () => {
    const state = reduce(initialState, { type: 'jobs', jobs: [job({ id: 'old', createdAt: 1 }), job({ id: 'new', createdAt: 5 })] });
    expect(jobList(state).map((j) => j.id)).toEqual(['new', 'old']);
  });

  it('loads a job detail, then follows its steps and approvals', () => {
    const detail: JobDetail = { ...job(), steps: [step()], approvals: [], projectPath: '/p', mergeCommand: null };
    let state: V2State = reduce(initialState, { type: 'detail', detail });
    expect(stepsOf(state, 'J1')).toHaveLength(1);
    expect(state.extras.J1!.projectPath).toBe('/p');

    state = reduce(state, event({ type: 'step.upsert', step: step({ id: 'S2', seq: 2, kind: 'implement' }) }));
    state = reduce(state, event({ type: 'step.upsert', step: step({ state: 'succeeded' }) }));
    expect(stepsOf(state, 'J1').map((s) => [s.id, s.state])).toEqual([
      ['S1', 'succeeded'],
      ['S2', 'running'],
    ]);

    state = reduce(state, event({ type: 'approval.upsert', approval: approval() }));
    expect(approvalsOf(state, 'J1')[0]!.decision).toBeNull();
    state = reduce(state, event({ type: 'approval.upsert', approval: approval({ decision: 'allow', decidedAt: 3000 }) }));
    expect(approvalsOf(state, 'J1')).toHaveLength(1);
    expect(approvalsOf(state, 'J1')[0]!.decision).toBe('allow');
    // Project path survives events that arrive after the detail.
    expect(state.extras.J1!.projectPath).toBe('/p');
  });

  it('keeps steps for jobs it has not loaded yet', () => {
    const state = reduce(initialState, event({ type: 'step.upsert', step: step({ jobId: 'J9' }) }));
    expect(stepsOf(state, 'J9')).toHaveLength(1);
    expect(approvalsOf(state, 'J9')).toEqual([]);
  });

  it('marks the states that need you', () => {
    expect(tone('plan_review')).toBe('attention');
    expect(tone('needs_approval')).toBe('attention');
    expect(tone('implementing')).toBe('active');
    expect(tone('done')).toBe('ok');
    expect(tone('failed')).toBe('danger');
  });
});
