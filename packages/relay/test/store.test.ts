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
  return store.createJob({ projectId: project.id, prompt: 'Build it' }, 'user');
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
    expect(migrate(fresh)).toEqual([1, 2]);
    expect(migrate(fresh)).toEqual([]);
    fresh.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, ?, 0)').run('future');
    expect(() => migrate(fresh)).toThrow(/schema version 99/);
  });

  it('are numbered without gaps', () => {
    expect(loadMigrations().map((m) => m.version)).toEqual([1, 2]);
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

  it('lists newest jobs first and filters by state', () => {
    const a = newJob();
    clock += 1;
    const b = newJob();
    store.cancelJob(a.id, 'user');
    expect(store.listJobs({ limit: 10 }).map((j) => j.id)).toEqual([b.id, a.id]);
    expect(store.listJobs({ state: 'cancelled', limit: 10 }).map((j) => j.id)).toEqual([a.id]);
  });
});
