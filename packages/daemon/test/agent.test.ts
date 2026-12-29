import { execSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentProfile } from '@relay/agents';
import { ulid, type AssignedStep, type StepInput } from '@relay/protocol/v2';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { git } from '../src/git.js';
import { DEFAULT_REVIEW_COMMANDS } from '../src/policy.js';
import { checkModel } from '../src/check.js';
import { RateLimitedError } from '../src/converse.js';
import { AgentRunner } from '../src/runners/agent.js';
import { pair, startDaemon, startRelay, waitFor, type TestRelay } from './helpers.js';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude.mjs');
chmodSync(FAKE, 0o755);
const fake: AgentProfile = { id: 'fake', label: 'Fake Claude', command: FAKE, permissionMode: 'default' };

let root: string;
let repo: string;
let logFile: string;
let runner: AgentRunner;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'relay-agent-'));
  repo = join(root, 'Projects', 'demo');
  mkdirSync(join(repo, 'node_modules', 'left-pad'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'left-pad', 'index.js'), '');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  execSync('git init -q -b main && git config user.name Test && git config user.email test@example.com && git add -A && git commit -qm init', { cwd: repo });
  logFile = join(root, 'decisions.log');
  process.env.FAKE_CLAUDE_LOG = logFile;
  runner = new AgentRunner({
    planner: fake,
    worker: fake,
    reviewer: fake,
    allowedWorkdirs: [join(root, 'Projects')],
    worktreeRoot: join(root, 'worktrees'),
    reviewCommands: DEFAULT_REVIEW_COMMANDS,
    stepTimeoutMs: 30_000,
    logDir: join(root, 'logs'),
  });
});

afterEach(() => {
  delete process.env.FAKE_CLAUDE_LOG;
});

const decisions = () =>
  existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { input: { command?: string; file_path?: string }; behavior: string }) : [];

function step(input: StepInput, branch = 'relay/test', attempt = 1): AssignedStep {
  return { stepId: ulid(), jobId: ulid(), kind: input.kind, attempt, input, projectPath: repo, branch, leaseMs: 60_000 };
}

const TASKS = [
  { title: 'Write hello', detail: 'Create hello.txt', files: ['hello.txt'] },
  { title: 'Write bye', detail: 'Create bye.txt', files: ['bye.txt'] },
];
const implement = (n: number): StepInput => ({ kind: 'implement', prompt: 'Say hi', task: TASKS[n - 1]!, taskNumber: n, taskCount: 2 });

describe('AgentRunner', () => {
  it('plans read-only, on a new branch that remembers where it started', async () => {
    const plan = step({ kind: 'plan', prompt: 'Say hi' });
    const output = await runner.run(plan, new AbortController().signal);
    expect(output).toEqual({ tasks: TASKS });

    const head = await git(repo, ['rev-parse', 'HEAD']);
    expect(await git(repo, ['rev-parse', 'relay/test'])).toBe(head);
    expect(await git(repo, ['config', '--get', 'branch.relay/test.relayBase'])).toBe(head);
    expect(decisions().map((d) => [d.input.command, d.behavior])).toEqual([
      ['git log --oneline', 'allow'],
      ['rm -rf build', 'deny'],
    ]);
    expect(runner.takeUsage(plan)).toEqual({ agent: 'fake', model: 'default', inputTokens: 100, outputTokens: 20, costUsd: 0.01 });
    expect(existsSync(join(root, 'worktrees', plan.jobId))).toBe(false); // attempt folder cleaned up
    expect(await git(repo, ['worktree', 'list'])).not.toContain('worktrees');
  });

  it('commits each task to the job branch without touching your checkout', async () => {
    await runner.run(step({ kind: 'plan', prompt: 'Say hi' }), new AbortController().signal);
    const first = await runner.run(step(implement(1)), new AbortController().signal);
    expect(first).toEqual({ summary: 'Created hello.txt.' });
    await runner.run(step(implement(2)), new AbortController().signal);

    expect((await git(repo, ['log', '--format=%s', 'relay/test'])).split('\n')).toEqual(['Write bye', 'Write hello', 'init']);
    const files = await git(repo, ['ls-tree', '-r', '--name-only', 'relay/test']);
    expect(files.split('\n').sort()).toEqual(['.gitignore', 'README.md', 'bye.txt', 'hello.txt']); // node_modules link not committed
    expect(await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
    expect(existsSync(join(repo, 'hello.txt'))).toBe(false);
    expect(decisions().filter((d) => d.input.file_path === '/etc/passwd').map((d) => d.behavior)).toEqual(['deny', 'deny']);
  });

  it('fails an implement step that changes nothing, and keeps the branch as it was', async () => {
    await runner.run(step({ kind: 'plan', prompt: 'Say hi' }), new AbortController().signal);
    const before = await git(repo, ['rev-parse', 'relay/test']);
    const idle = step({ kind: 'implement', prompt: 'Say hi', task: { title: 'Do nothing', detail: '', files: [] }, taskNumber: 1, taskCount: 1 });
    await expect(runner.run(idle, new AbortController().signal)).rejects.toThrow(/changed no files\. It replied: Once upon a time/);
    expect(await git(repo, ['rev-parse', 'relay/test'])).toBe(before);
  });

  it('saves each attempt\'s conversation for checking later', async () => {
    const plan = step({ kind: 'plan', prompt: 'Say hi' });
    await runner.run(plan, new AbortController().signal);
    const lines = readFileSync(join(root, 'logs', plan.jobId, `${plan.stepId}-1.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.type)).toEqual(['prompt', 'permission', 'permission', 'text', 'end']);
    expect(lines[0]).toMatchObject({ kind: 'plan', attempt: 1, profile: 'fake' });
    expect(lines[2]).toMatchObject({ tool: 'Bash', allowed: false, reason: expect.stringContaining('read-only') });
    expect(lines.at(-1)).toMatchObject({ type: 'end', ok: true, inputTokens: 100 });
  });

  it('never charges for a local model', async () => {
    const local = new AgentRunner({
      planner: { ...fake, env: { ANTHROPIC_BASE_URL: 'http://localhost:11434' } },
      worker: fake,
      reviewer: fake,
      allowedWorkdirs: [join(root, 'Projects')],
      worktreeRoot: join(root, 'worktrees'),
      reviewCommands: DEFAULT_REVIEW_COMMANDS,
      stepTimeoutMs: 30_000,
    });
    const plan = step({ kind: 'plan', prompt: 'Say hi' });
    await local.run(plan, new AbortController().signal);
    expect(local.takeUsage(plan)).toMatchObject({ inputTokens: 100, outputTokens: 20, costUsd: 0 });
  });

  it('asks you about requests the rules leave open', async () => {
    const asked: string[] = [];
    const context = {
      ask: async (request: { tool: string; input: unknown; reason: string }) => {
        asked.push(`${request.tool} ${(request.input as { command: string }).command}`);
        return { allow: true };
      },
    };
    await runner.run(step({ kind: 'review', prompt: 'Say hi', tasks: TASKS }), new AbortController().signal, context);
    expect(asked).toEqual(['Bash npm test && rm -rf /']);
    expect(decisions().slice(-2).map((d) => [d.input.command, d.behavior])).toEqual([
      ['npm test', 'allow'],
      ['npm test && rm -rf /', 'allow'],
    ]);
  });

  it('reports a usage limit with when to try again', async () => {
    process.env.FAKE_RATE_LIMIT = '1';
    try {
      const error = await runner.run(step({ kind: 'plan', prompt: 'x' }), new AbortController().signal).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RateLimitedError);
      expect((error as RateLimitedError).retryAt).toBeGreaterThan(Date.now() + 3_000_000);
    } finally {
      delete process.env.FAKE_RATE_LIMIT;
    }
  });

  it('checks that a model answers a one-line instruction', async () => {
    expect(await checkModel(fake)).toMatchObject({ ok: true });
    expect(await checkModel({ ...fake, command: '/nonexistent/claude' })).toMatchObject({ ok: false, detail: expect.stringContaining("didn't answer") });
  });

  it('reviews the whole diff and may only run test commands', async () => {
    await runner.run(step({ kind: 'plan', prompt: 'Say hi' }), new AbortController().signal);
    await runner.run(step(implement(1)), new AbortController().signal);
    const verdict = await runner.run(step({ kind: 'review', prompt: 'Say hi', tasks: TASKS }), new AbortController().signal);
    expect(verdict).toEqual({ verdict: 'approve', summary: 'Both files are there' });
    expect(decisions().slice(-2).map((d) => [d.input.command, d.behavior])).toEqual([
      ['npm test', 'allow'],
      ['npm test && rm -rf /', 'deny'],
    ]);
  });

  it('refuses folders outside the allow-list and folders that are not repositories', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'elsewhere-'));
    await expect(runner.run({ ...step({ kind: 'plan', prompt: 'x' }), projectPath: outside }, new AbortController().signal)).rejects.toThrow(/outside the folders/);
    const plain = join(root, 'Projects', 'not-a-repo');
    mkdirSync(plain);
    await expect(runner.run({ ...step({ kind: 'plan', prompt: 'x' }), projectPath: plain }, new AbortController().signal)).rejects.toThrow(/git repository/);
  });
});

describe('a real job, end to end', () => {
  let relay: TestRelay;
  afterEach(async () => relay?.close());

  it('plans, waits for approval, implements, reviews, and leaves a branch to merge', async () => {
    relay = await startRelay();
    const config = await pair(relay);
    const daemon = startDaemon(config, runner);
    try {
      const project = relay.store.createProject({ name: 'demo', path: repo });
      const { id } = relay.store.createJob({ projectId: project.id, prompt: 'Say hi' }, 'user');
      // Play your phone: deny whatever the agents ask about (the fake asks for `rm -rf build`, etc.).
      const phone = setInterval(() => {
        for (const approval of relay.store.getJob(id)?.approvals ?? []) {
          if (!approval.decision) relay.store.decideApproval(id, approval.id, 'deny', 'no', 'user');
        }
      }, 20);
      onTestFinished(() => clearInterval(phone));

      const review = await waitFor(() => relay.store.getJob(id)?.state === 'plan_review' && relay.store.getJob(id), 'the plan to be ready');
      expect(review.plan?.tasks.map((t) => t.title)).toEqual(['Write hello', 'Write bye']);
      expect(review.steps[0]!.usage).toMatchObject({ inputTokens: 100, outputTokens: 20 });

      relay.store.approvePlan(id, undefined, 'user');
      const done = await waitFor(() => relay.store.getJob(id)?.state === 'done' && relay.store.getJob(id), 'the job to finish', 15_000);
      expect(done.steps.map((s) => [s.kind, s.state])).toEqual([
        ['plan', 'succeeded'],
        ['implement', 'succeeded'],
        ['implement', 'succeeded'],
        ['review', 'succeeded'],
      ]);

      execSync(done.mergeCommand!, { stdio: 'ignore', shell: '/bin/bash' });
      expect(readFileSync(join(repo, 'hello.txt'), 'utf8')).toBe('Write hello\n');
      expect(readFileSync(join(repo, 'bye.txt'), 'utf8')).toBe('Write bye\n');
      expect(await git(repo, ['branch', '--list', 'relay/*'])).toBe('');
      expect(done.approvals.map((a) => [a.tool, (a.input as { command?: string }).command, a.decision])).toEqual([
        ['Bash', 'rm -rf build', 'deny'],
        ['Bash', 'npm test && rm -rf /', 'deny'],
      ]);
    } finally {
      daemon.stop();
    }
  }, 30_000);
});
