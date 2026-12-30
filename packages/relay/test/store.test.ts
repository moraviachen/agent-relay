import type { JobDetail, RelayEventV2 } from '@relay/protocol/v2';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../src/db/database.js';
import { loadMigrations, migrate } from '../src/db/migrate.js';
import { RelayStore, StoreError } from '../src/store/RelayStore.js';

const LEASE = 60_000;
const PLAN = { tasks: [{ title: 'One' }, { title: 'Two' }] };

let db: Db;
let clock: number;
let store: RelayStore;
let heard: RelayEventV2[];

beforeEach(() => {
  db = openDatabase(':memory:');
  migrate(db);
  clock = 1_800_000_000_000;
  store = new RelayStore(db, { now: () => clock });
  heard = [];
  store.subscribe((event) => heard.push(event));
});

function newJob(): JobDetail {
  const project = store.createProject({ name: 'cats', path: '~/Projects/cats' });
  return store.createJob({ projectId: project.id, prompt: 'Build it', autopilot: true }, 'user');
}

/** Claims the next step, starts it and finishes it with `output`. */
function work(output: unknown): JobDetail {
  const step = store.claimStep('mac', LEASE);
  if (!step) throw new Error('nothing to claim');
  store.startStep(step.id, step.attempt, 'device:mac');
  return store.succeedStep(step.id, step.attempt, output, 'device:mac');
}

function expectError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(StoreError);
    expect((error as StoreError).code).toBe(code);
    return;
  }
  throw new Error(`expected a ${code} error`);
}

describe('migrations', () => {
  it('apply once and refuse a database newer than the code', () => {
    const fresh = openDatabase(':memory:');
    expect(migrate(fresh)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(migrate(fresh)).toEqual([]);
    fresh.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, ?, 0)').run('future');
    expect(() => migrate(fresh)).toThrow(/schema version 99/);
  });

  it('are numbered without gaps', () => {
    expect(loadMigrations().map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('migration 003 (plan review)', () => {
  it('rebuilds the jobs table without losing jobs or their steps', () => {
    const old = openDatabase(':memory:');
    migrate(old, loadMigrations().slice(0, 2));
    old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('P', 'p', '/p', 0);
      INSERT INTO jobs (id, project_id, prompt, state, created_at, updated_at) VALUES ('01JF3Z8Q4W5X6Y7Z8A9B0C1D2E', 'P', 'x', 'done', 0, 0);
      INSERT INTO steps (id, job_id, seq, kind, state, input, created_at) VALUES ('S', '01JF3Z8Q4W5X6Y7Z8A9B0C1D2E', 1, 'plan', 'succeeded', '{}', 0);`);
    expect(migrate(old)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(old.prepare('SELECT autopilot, branch FROM jobs').get()).toEqual({ autopilot: 1, branch: 'relay/8a9b0c1d2e' });
    expect(old.prepare('SELECT COUNT(*) AS n FROM steps').get()).toEqual({ n: 1 });
  });
});

describe('RelayStore', () => {
  it('creates a queued job with its plan step and publishes both', () => {
    const job = newJob();
    expect(job.state).toBe('queued');
    expect(job.steps).toMatchObject([{ seq: 1, kind: 'plan', state: 'queued', attempt: 0, input: { kind: 'plan', prompt: 'Build it' } }]);
    expect(heard.map((e) => e.type)).toEqual(['job.upsert', 'step.upsert']);
    expect(store.eventsAfter(0).map((e) => e.seq)).toEqual(heard.map((e) => e.seq));
  });

  it('runs a job to done through claim, start and succeed', () => {
    const { id } = newJob();
    expect(work(PLAN)).toMatchObject({ state: 'implementing', taskIndex: 0 });
    expect(work({ summary: 'one' })).toMatchObject({ state: 'implementing', taskIndex: 1 });
    expect(work({})).toMatchObject({ state: 'reviewing' });
    const done = work({ verdict: 'approve' });
    expect(done.state).toBe('done');
    expect(done.steps.map((s) => [s.kind, s.state, s.attempt])).toEqual([
      ['plan', 'succeeded', 1],
      ['implement', 'succeeded', 1],
      ['implement', 'succeeded', 1],
      ['review', 'succeeded', 1],
    ]);
    expect(store.claimStep('mac', LEASE)).toBeUndefined();
    expect(store.getJob(id)?.version).toBeGreaterThan(1);
    const seqs = store.eventsAfter(0).map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('writes and publishes nothing when a request is refused', () => {
    expectError(() => store.createJob({ projectId: '01JF3Z8Q4W5X6Y7Z8A9B0C1D2E', prompt: 'x' }, 'user'), 'not_found');
    expect(store.eventsAfter(0)).toEqual([]);
    expect(heard).toEqual([]);

    const job = newJob();
    store.cancelJob(job.id, 'user');
    const before = store.eventsAfter(0).length;
    expectError(() => store.cancelJob(job.id, 'user'), 'conflict');
    expect(store.eventsAfter(0)).toHaveLength(before);
  });

  it('requeues a step whose lease ran out and rejects the old attempt', () => {
    newJob();
    const first = store.claimStep('mac', LEASE)!;
    store.startStep(first.id, first.attempt, 'device:mac');

    clock += LEASE + 1;
    expect(store.expireLeases()).toBe(1);
    const requeued = store.getJob(first.jobId)!.steps[0]!;
    expect(requeued).toMatchObject({ state: 'queued', attempt: 1, error: 'lease expired', leaseDeviceId: null });

    const second = store.claimStep('other-mac', LEASE)!;
    expect(second).toMatchObject({ id: first.id, attempt: 2, leaseDeviceId: 'other-mac' });

    // The first device comes back late: its result must not count.
    expectError(() => store.succeedStep(first.id, 1, PLAN, 'device:mac'), 'stale_attempt');
    expectError(() => store.renewLease(first.id, 1, LEASE), 'stale_attempt');
    expect(store.succeedStep(second.id, 2, PLAN, 'device:other-mac').state).toBe('implementing');
  });

  it('keeps a renewed lease alive', () => {
    newJob();
    const step = store.claimStep('mac', LEASE)!;
    clock += LEASE - 1000;
    store.renewLease(step.id, step.attempt, LEASE);
    clock += LEASE - 1000;
    expect(store.expireLeases()).toBe(0);
  });

  it('fails the job after the last attempt', () => {
    const job = newJob();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const step = store.claimStep('mac', LEASE)!;
      expect(step.attempt).toBe(attempt);
      store.failStep(step.id, step.attempt, `crash ${attempt}`, 'device:mac');
    }
    const failed = store.getJob(job.id)!;
    expect(failed.state).toBe('failed');
    expect(failed.error).toBe('plan step failed 3 times: crash 3');
    expect(failed.steps[0]).toMatchObject({ state: 'failed', error: 'crash 3' });
    expect(store.claimStep('mac', LEASE)).toBeUndefined();
  });

  it('retries a step whose output is invalid', () => {
    newJob();
    const step = store.claimStep('mac', LEASE)!;
    const job = store.succeedStep(step.id, step.attempt, { tasks: [] }, 'device:mac');
    expect(job.state).toBe('planning');
    expect(job.steps[0]).toMatchObject({ state: 'queued', output: null });
    expect(job.steps[0]!.error).toContain('plan output is invalid');
    expect(store.claimStep('mac', LEASE)?.attempt).toBe(2);
  });

  it('cancels open steps with the job, and the device can no longer report', () => {
    const job = newJob();
    const step = store.claimStep('mac', LEASE)!;
    const cancelled = store.cancelJob(job.id, 'user');
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.steps[0]!.state).toBe('cancelled');
    expectError(() => store.succeedStep(step.id, step.attempt, PLAN, 'device:mac'), 'stale_attempt');
  });

  it('waits for plan approval unless on autopilot, and records usage', () => {
    const project = store.createProject({ name: 'cats', path: '~/Projects/my cats' });
    const job = store.createJob({ projectId: project.id, prompt: 'Build it' }, 'user');
    expect(job).toMatchObject({ autopilot: false, branch: `relay/${job.id.slice(-10).toLowerCase()}`, projectPath: '~/Projects/my cats', mergeCommand: null });

    const plan = store.claimStep('mac', LEASE)!;
    const usage = { model: 'claude', inputTokens: 1200, outputTokens: 300, costUsd: 0.02 };
    const review = store.succeedStep(plan.id, plan.attempt, PLAN, 'device:mac', usage);
    expect(review.state).toBe('plan_review');
    expect(review.steps[0]!.usage).toEqual({ inputTokens: 1200, outputTokens: 300, costUsd: 0.02 });
    expect(store.claimStep('mac', LEASE)).toBeUndefined(); // nothing to do until you approve

    expectError(() => store.approvePlan(job.id, [], 'user'), 'conflict');
    expect(store.approvePlan(job.id, [{ title: 'Only this', detail: '', files: [] }], 'user')).toMatchObject({
      state: 'implementing',
      plan: { tasks: [{ title: 'Only this' }] },
    });
    expect(work({})).toMatchObject({ state: 'reviewing' });
    const done = work({ verdict: 'approve' });
    expect(done.mergeCommand).toBe(`cd ~/'Projects/my cats' && git merge --no-ff --no-edit ${done.branch} && git branch -d ${done.branch}`);
  });

  it('plans again when you ask for changes', () => {
    const project = store.createProject({ name: 'cats', path: '/p' });
    const job = store.createJob({ projectId: project.id, prompt: 'Build it' }, 'user');
    work(PLAN);
    const again = store.requestPlanChanges(job.id, 'Fewer steps', 'user');
    expect(again.state).toBe('queued');
    expect(again.steps.at(-1)).toMatchObject({ kind: 'plan', state: 'queued', input: { feedback: 'Fewer steps' } });
  });

  it('pauses for a tool request until you answer it', () => {
    const job = newJob();
    const step = store.claimStep('mac', LEASE)!;
    store.startStep(step.id, 1, 'device:mac');
    const request = { stepId: step.id, attempt: 1, requestId: '01JF3Z8Q4W5X6Y7Z8A9B0C1D2E', tool: 'Bash', input: { command: 'make' }, reason: 'not a read-only command' };
    expect(store.requestApproval(request, 'device:mac')).toMatchObject({ decision: null, tool: 'Bash' });
    store.requestApproval(request, 'device:mac'); // a resend changes nothing
    expect(store.getJob(job.id)).toMatchObject({ state: 'needs_approval', pausedFrom: 'planning', approvals: [{ id: request.requestId }] });

    const answered = store.decideApproval(job.id, request.requestId, 'allow', undefined, 'user');
    expect(answered).toMatchObject({ state: 'planning', approvals: [{ decision: 'allow', decidedBy: 'user' }] });
    expectError(() => store.decideApproval(job.id, request.requestId, 'deny', undefined, 'user'), 'conflict');
    expect(heard.some((e) => e.type === 'approval.upsert' && e.approval.decision === 'allow')).toBe(true);
    expect(store.decidedApprovals(step.id, 1)).toHaveLength(1);
  });

  it('denies a request nobody answers, and drops requests of an attempt that ended', () => {
    const job = newJob();
    const step = store.claimStep('mac', LEASE)!;
    store.startStep(step.id, 1, 'device:mac');
    store.requestApproval({ stepId: step.id, attempt: 1, requestId: '01JF3Z8Q4W5X6Y7Z8A9B0C1D2A', tool: 'Bash', input: {}, reason: 'r' }, 'device:mac');
    clock += 31 * 60_000;
    store.renewLease(step.id, 1, LEASE);
    expect(store.expireApprovals(30 * 60_000)).toBe(1);
    expect(store.getJob(job.id)).toMatchObject({ state: 'planning', approvals: [{ decision: 'deny', decidedBy: 'system', note: expect.stringContaining('30 minutes') }] });

    store.requestApproval({ stepId: step.id, attempt: 1, requestId: '01JF3Z8Q4W5X6Y7Z8A9B0C1D2B', tool: 'Bash', input: {}, reason: 'r' }, 'device:mac');
    store.failStep(step.id, 1, 'crashed', 'device:mac');
    const after = store.getJob(job.id)!;
    expect(after.state).toBe('planning'); // retried, and no longer waiting
    expect(after.approvals[1]).toMatchObject({ decision: 'deny', note: 'The step ended before an answer.' });
    expect(() => store.decideApproval(job.id, '01JF3Z8Q4W5X6Y7Z8A9B0C1D2B', 'allow', undefined, 'user')).toThrow();
  });

  it('waits out a usage limit without using up an attempt', () => {
    const job = newJob();
    const step = store.claimStep('mac', LEASE)!;
    const retryAt = clock + 60_000;
    store.failStep(step.id, 1, 'usage limit', 'device:mac', undefined, retryAt);
    expect(store.getJob(job.id)!.steps[0]).toMatchObject({ state: 'queued', attempt: 1, maxAttempts: 4, notBefore: retryAt });
    expect(store.claimStep('mac', LEASE)).toBeUndefined();
    clock = retryAt;
    expect(store.claimStep('mac', LEASE)).toMatchObject({ attempt: 2, notBefore: null });
  });

  it('lists newest jobs first and filters by state', () => {
    const a = newJob();
    clock += 1;
    const b = newJob();
    store.cancelJob(a.id, 'user');
    expect(store.listJobs({ limit: 10 }).map((j) => j.id)).toEqual([b.id, a.id]);
    expect(store.listJobs({ state: 'cancelled', limit: 10 }).map((j) => j.id)).toEqual([a.id]);
  });
});
