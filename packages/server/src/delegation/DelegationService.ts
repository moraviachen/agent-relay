import { randomBytes } from 'node:crypto';
import type { DelegationItem, DelegationStatus, SessionSummary } from '@relay/protocol';
import { isAuthorized } from '../auth.js';
import type { BackendRegistry } from '../backends/registry.js';
import type { DelegationAccess } from '@relay/agents';
import { delegationPolicy, DELEGATION_TOOL_NAMES, MCP_SERVER_NAME } from './policy.js';
import type { Session, TurnOutcome } from '../sessions/Session.js';
import { HttpError, type SessionManager } from '../sessions/SessionManager.js';
import { truncate } from '../sessions/toolSummary.js';

export interface ToolResult {
  text: string;
  isError?: boolean;
}

interface Job {
  parentId: string;
  workerId: string;
  round: number;
  task: string;
  done: Promise<TurnOutcome>;
  outcome?: TurnOutcome;
  cancelled: boolean;
}

const MAX_RESULT_CHARS = 8000;

/**
 * Lets an orchestrator session (Claude) hand tasks to worker sessions running
 * on another backend (a local model). Workers are ordinary sessions with a
 * `parentId`, so you can open and watch them, and the orchestrator's
 * transcript gets a `delegation` card per worker.
 *
 * Tool calls never block for long: they wait up to `waitSeconds` and then
 * report "still running", so no MCP client timeout can cut a job off.
 */
export class DelegationService {
  private readonly secrets = new Map<string, string>();
  private readonly jobs = new Map<string, Job>();

  constructor(
    private readonly sessions: SessionManager,
    private readonly backends: BackendRegistry,
    private readonly options: { baseUrl: () => string; waitSeconds: number },
  ) {}

  // -------------------------------------------------------------------------
  // Access for orchestrator processes
  // -------------------------------------------------------------------------

  accessFor(session: Session): DelegationAccess | undefined {
    const worker = this.backends.workerFor(session.getSummary().backend);
    if (!worker) return undefined;
    let secret = this.secrets.get(session.id);
    if (!secret) {
      secret = randomBytes(24).toString('base64url');
      this.secrets.set(session.id, secret);
    }
    return {
      mcpUrl: `${this.options.baseUrl()}/mcp/${session.id}`,
      secret,
      serverName: MCP_SERVER_NAME,
      allowedTools: DELEGATION_TOOL_NAMES,
      systemPrompt: delegationPolicy(worker.label),
    };
  }

  authorize(sessionId: string, header: string | undefined): boolean {
    const secret = this.secrets.get(sessionId);
    return Boolean(secret) && isAuthorized(header, secret!);
  }

  // -------------------------------------------------------------------------
  // Tools
  // -------------------------------------------------------------------------

  async delegate(parentId: string, task: string, workerId?: string): Promise<ToolResult> {
    const parent = this.sessions.get(parentId);
    const workerBackend = this.backends.workerFor(parent.getSummary().backend);
    if (!workerBackend) return { text: 'Delegation is not configured for this session.', isError: true };
    const availability = await workerBackend.checkAvailability();
    if (!availability.available) {
      return { text: `The local worker is unavailable: ${availability.reason}. Do the task yourself.`, isError: true };
    }

    let worker: Session;
    let round = 1;
    if (workerId) {
      worker = this.ownedWorker(parentId, workerId);
      const previous = this.jobs.get(workerId);
      if (previous && !previous.outcome) {
        return { text: `Worker ${workerId} is still working. Call check_worker first.`, isError: true };
      }
      round = (previous?.round ?? 0) + 1;
    } else {
      worker = await this.sessions.create({
        backend: workerBackend.id,
        workdir: parent.getSummary().workdir,
        title: `↳ ${truncate(task.split('\n')[0]?.trim() || 'Delegated task', 56)}`,
        parentId,
      });
    }

    const brief = round === 1 ? workerBrief(task) : `Feedback from the reviewer:\n\n${task}`;
    const job: Job = {
      parentId,
      workerId: worker.id,
      round,
      task,
      cancelled: false,
      done: worker.sendAndWait(brief),
    };
    this.jobs.set(worker.id, job);
    this.updateCard(job, 'running');

    void job.done.then((outcome) => {
      job.outcome = outcome;
      this.updateCard(job, job.cancelled ? 'cancelled' : outcome.ok ? 'done' : 'error');
    });

    return this.waitAndReport(job);
  }

  async check(parentId: string, workerId: string): Promise<ToolResult> {
    this.ownedWorker(parentId, workerId);
    const job = this.jobs.get(workerId);
    if (!job) return { text: `No task has been given to worker ${workerId}.`, isError: true };
    return this.waitAndReport(job);
  }

  async cancel(parentId: string, workerId: string): Promise<ToolResult> {
    const worker = this.ownedWorker(parentId, workerId);
    const job = this.jobs.get(workerId);
    if (!job || job.outcome) return { text: `Worker ${workerId} is not running.` };
    job.cancelled = true;
    worker.interrupt();
    this.updateCard(job, 'cancelled');
    return { text: `Cancelled worker ${workerId}. Its partial edits are still on disk; review or revert them.` };
  }

  /** Mirror a worker's "needs approval" state onto its card in the orchestrator. */
  onSessionChanged(summary: SessionSummary): void {
    const job = summary.parentId ? this.jobs.get(summary.id) : undefined;
    if (!job || job.outcome || job.cancelled) return;
    this.updateCard(job, summary.status === 'awaiting_input' ? 'awaiting_input' : 'running');
  }

  forget(sessionId: string): void {
    this.secrets.delete(sessionId);
    this.jobs.delete(sessionId);
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private ownedWorker(parentId: string, workerId: string): Session {
    let worker: Session;
    try {
      worker = this.sessions.get(workerId);
    } catch {
      throw new HttpError(404, `Unknown worker ${workerId}`);
    }
    if (worker.getSummary().parentId !== parentId) throw new HttpError(403, `Worker ${workerId} belongs to another session`);
    return worker;
  }

  private async waitAndReport(job: Job): Promise<ToolResult> {
    const timeout = new Promise<'timeout'>((resolve) =>
      setTimeout(() => resolve('timeout'), this.options.waitSeconds * 1000).unref(),
    );
    const result = await Promise.race([job.done, timeout]);
    if (result === 'timeout') {
      const status = this.sessions.get(job.workerId).getSummary().status;
      const waiting = status === 'awaiting_input' ? ' It is waiting for the user to approve an action in the worker session.' : '';
      return {
        text: `Worker ${job.workerId} is still working (round ${job.round}).${waiting} Call check_worker with worker_id="${job.workerId}" to keep waiting.`,
      };
    }
    return { text: formatOutcome(job, result), isError: !result.ok && !job.cancelled };
  }

  private updateCard(job: Job, status: DelegationStatus): void {
    const parent = this.sessions.find(job.parentId);
    const worker = this.sessions.find(job.workerId);
    if (!parent || !worker) return;
    const id = `delegation-${job.workerId}`;
    const existing = parent.findItem(id);
    const item: DelegationItem = {
      kind: 'delegation',
      id,
      at: existing?.at ?? new Date().toISOString(),
      workerSessionId: job.workerId,
      workerLabel: worker.getSummary().backendLabel,
      task: job.task,
      status,
      round: job.round,
      filesChanged: [...new Set((job.outcome?.changes ?? []).map((change) => change.path))],
      result: job.outcome?.text ? truncate(job.outcome.text, 600) : undefined,
    };
    parent.upsertItem(item);
  }
}

function workerBrief(task: string): string {
  return `You are a coding worker. A senior engineer will review your changes.
Work only inside the current folder. Read files before editing them.
You cannot run shell commands; don't try. Make the requested change, nothing more.
When finished, reply with a short summary: what you changed, and anything you were unsure about.

Task:
${task}`;
}

function formatOutcome(job: Job, outcome: TurnOutcome): string {
  const lines: string[] = [];
  if (job.cancelled) lines.push(`Worker ${job.workerId} was cancelled (round ${job.round}).`);
  else if (outcome.ok) lines.push(`Worker ${job.workerId} finished (round ${job.round}).`);
  else lines.push(`Worker ${job.workerId} failed (round ${job.round}): ${outcome.error ?? 'unknown error'}`);

  if (outcome.changes.length === 0) {
    lines.push('', 'It changed no files.');
  } else {
    lines.push('', 'Files changed:');
    for (const change of outcome.changes) {
      lines.push(`- ${change.path} (${change.tool})`, indent(change.detail));
    }
  }
  lines.push('', "Worker's summary:", outcome.text.trim() || '(none)');
  lines.push(
    '',
    `Next: read the changed files and verify them (run tests yourself; the worker can't). ` +
      `To request changes, call delegate_to_local with worker_id="${job.workerId}" and specific feedback.`,
  );
  return truncate(lines.join('\n'), MAX_RESULT_CHARS);
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');
}
