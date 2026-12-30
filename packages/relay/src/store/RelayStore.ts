/**
 * All reads and writes of relay state. Every change runs in one transaction:
 * the state machine decides, the store applies the decision, and each changed
 * job or step is appended to `events`. Listeners hear about events only after
 * the transaction commits, so nobody sees a change that was rolled back.
 */
import type {
  ApprovalView,
  CreateJobBody,
  CreateProjectBody,
  JobDetail,
  JobState,
  JobView,
  ProjectView,
  RelayEventV2,
  StepKind,
  StepState,
  StepUsage,
  StepView,
  Task,
  UsageReport,
} from '@relay/protocol/v2';
import { ROLE_FOR_STEP, whyNot, type RoleChoices } from '@relay/protocol/v2';
import type {
  ChatDetail,
  ChatMessageState,
  ChatMessageView,
  ChatResult,
  ChatTurn,
  ChatView,
  CreateChatBody,
} from '@relay/protocol/v2';
import { transaction, type Db } from '../db/database.js';
import { createJob, decide, MAX_ATTEMPTS, type Command, type JobInput, type JobSnapshot } from '../orchestrator/machine.js';
import { ulid } from '../ulid.js';
import { machineAgents, resolveJobAgents } from './machines.js';

export type StoreErrorCode = 'not_found' | 'conflict' | 'stale_attempt' | 'unauthorized' | 'invalid';

export class StoreError extends Error {
  constructor(
    readonly code: StoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface StoreOptions {
  now?: () => number;
}

type Listener = (event: RelayEventV2) => void;

export type HandleOutcome<T> =
  | { duplicate: false; ok: true; value: T }
  | { duplicate: boolean; ok: boolean; code?: string; error?: string; value?: undefined };

interface ProjectRow {
  id: string;
  device_id: string | null;
  name: string;
  path: string;
  created_at: number;
}

interface JobRow {
  id: string;
  project_id: string;
  prompt: string;
  state: JobState;
  paused_from: JobState | null;
  autopilot: number;
  rework_count: number;
  plan: string | null;
  task_index: number;
  branch: string;
  error: string | null;
  agents: string | null;
  version: number;
  created_at: number;
  updated_at: number;
}

interface StepRow {
  id: string;
  job_id: string;
  seq: number;
  kind: StepKind;
  state: StepState;
  attempt: number;
  max_attempts: number;
  lease_device_id: string | null;
  lease_expires_at: number | null;
  input: string;
  output: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  not_before: number | null;
  agent: string | null;
  model: string | null;
}

interface ApprovalRow {
  id: string;
  step_id: string;
  attempt: number;
  tool: string;
  input: string;
  reason: string;
  decision: 'allow' | 'deny' | null;
  note: string | null;
  decided_by: string | null;
  created_at: number;
  decided_at: number | null;
  job_id: string;
}

const APPROVAL_SELECT = 'SELECT a.*, s.job_id FROM approvals a JOIN steps s ON s.id = a.step_id';

const OPEN_STEP_STATES = "('queued','leased','running')";

export class RelayStore {
  private readonly listeners = new Set<Listener>();
  /** Events written by the current transaction, published after it commits. */
  private pending: RelayEventV2[] = [];
  /** Chat replies being written: turn id -> the text so far (live only). */
  private readonly streaming = new Map<string, string>();

  constructor(
    private readonly db: Db,
    private readonly options: StoreOptions = {},
  ) {}

  /** Hear about every committed event. Returns an unsubscribe function. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------

  createProject(body: CreateProjectBody): ProjectView {
    if (body.deviceId) {
      const device = this.db.prepare('SELECT revoked_at FROM devices WHERE id = ?').get(body.deviceId) as { revoked_at: number | null } | undefined;
      if (!device) throw new StoreError('not_found', `no device ${body.deviceId}`);
      if (device.revoked_at !== null) throw new StoreError('conflict', 'That machine was revoked.');
    }
    const row = this.db
      .prepare('INSERT INTO projects (id, device_id, name, path, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *')
      .get(ulid(this.now()), body.deviceId ?? null, body.name, body.path, this.now()) as unknown as ProjectRow;
    return projectView(row);
  }

  listProjects(): ProjectView[] {
    return (this.db.prepare('SELECT * FROM projects ORDER BY created_at').all() as unknown as ProjectRow[]).map(projectView);
  }

  // -------------------------------------------------------------------------
  // Jobs
  // -------------------------------------------------------------------------

  createJob(
    body: Pick<CreateJobBody, 'projectId' | 'prompt' | 'agents'> & { autopilot?: boolean },
    actor: string,
    /** The sign-in that started it (for "a job was started from another browser" notices). */
    session?: string,
  ): JobDetail {
    return this.write(() => {
      const project = this.db.prepare('SELECT device_id FROM projects WHERE id = ?').get(body.projectId) as
        | { device_id: string | null }
        | undefined;
      if (!project) throw new StoreError('not_found', `no project ${body.projectId}`);
      const agents = resolveJobAgents(this.db, project.device_id, body.agents);
      const { next, commands } = createJob(body.prompt, body.autopilot ?? false);
      const now = this.now();
      const id = ulid(now);
      const row = this.db
        .prepare(
          `INSERT INTO jobs (id, project_id, prompt, state, autopilot, branch, agents, created_session, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(
          id,
          body.projectId,
          body.prompt,
          next.state,
          next.autopilot ? 1 : 0,
          branchFor(id),
          agents ? JSON.stringify(agents) : null,
          session && session !== 'dev-token' ? session : null,
          now,
          now,
        ) as unknown as JobRow;
      this.emitJob(row, actor);
      for (const command of commands) this.run(command, row.id, actor, undefined);
      return this.detail(row.id);
    });
  }

  getJob(id: string): JobDetail | undefined {
    return this.jobRow(id) ? this.detail(id) : undefined;
  }

  listJobs(filter: { state?: JobState; limit: number }): JobView[] {
    const rows = filter.state
      ? this.db.prepare('SELECT * FROM jobs WHERE state = ? ORDER BY created_at DESC LIMIT ?').all(filter.state, filter.limit)
      : this.db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?').all(filter.limit);
    return (rows as unknown as JobRow[]).map(jobView);
  }

  /** Approves the plan of a job in plan_review, optionally with edited tasks. */
  approvePlan(id: string, tasks: Task[] | undefined, actor: string): JobDetail {
    return this.write(() => {
      this.apply(this.requireJob(id), { type: 'plan_approved', tasks }, actor);
      return this.detail(id);
    });
  }

  /** Sends a job in plan_review back for a new plan, with what to change. */
  requestPlanChanges(id: string, feedback: string, actor: string): JobDetail {
    return this.write(() => {
      this.apply(this.requireJob(id), { type: 'plan_changes_requested', feedback }, actor);
      return this.detail(id);
    });
  }

  cancelJob(id: string, actor: string): JobDetail {
    return this.write(() => {
      this.apply(this.requireJob(id), { type: 'cancel' }, actor);
      return this.detail(id);
    });
  }

  // -------------------------------------------------------------------------
  // Steps: the worker side. Every call after a claim must quote the attempt
  // the claim returned; once a lease expires and the step is claimed again,
  // anything still arriving for the old attempt is rejected (fencing).
  // -------------------------------------------------------------------------

  /** Hands the oldest queued step to a device with a lease. */
  claimStep(deviceId: string, leaseMs: number): StepView | undefined {
    return this.write(() => {
      const now = this.now();
      const row = this.db
        .prepare(
          `UPDATE steps
              SET state = 'leased', attempt = attempt + 1, lease_device_id = ?, lease_expires_at = ?,
                  error = NULL, not_before = NULL
            WHERE id = (
              SELECT s.id FROM steps s JOIN jobs j ON j.id = s.job_id JOIN projects p ON p.id = j.project_id
               WHERE s.state = 'queued'
                 AND (s.not_before IS NULL OR s.not_before <= ?)
                 AND j.state NOT IN ('needs_approval','done','failed','cancelled')
                 AND (p.device_id IS NULL OR p.device_id = ?)
               ORDER BY s.created_at, s.seq
               LIMIT 1)
            RETURNING *`,
        )
        .get(deviceId, now + leaseMs, now, deviceId) as unknown as StepRow | undefined;
      if (!row) return undefined;
      // Record which agent this attempt runs with, from the job's role choices.
      const job = this.db.prepare('SELECT agents FROM jobs WHERE id = ?').get(row.job_id) as { agents: string | null };
      if (job.agents) {
        const choice = (JSON.parse(job.agents) as RoleChoices)[ROLE_FOR_STEP[row.kind]];
        Object.assign(
          row,
          this.db.prepare('UPDATE steps SET agent = ?, model = ? WHERE id = ? RETURNING agent, model').get(choice.agent, choice.model ?? null, row.id),
        );
      }
      this.emitStep(row, `device:${deviceId}`);
      return this.view(row);
    });
  }

  startStep(stepId: string, attempt: number, actor: string): StepView {
    return this.write(() => {
      const step = this.fencedStep(stepId, attempt);
      if (step.state !== 'leased') throw new StoreError('conflict', `step is already ${step.state}`);
      this.markRunning(step, actor);
      return this.view(this.requireStep(stepId));
    });
  }

  renewLease(stepId: string, attempt: number, leaseMs: number): StepView {
    return this.write(() => {
      this.fencedStep(stepId, attempt);
      const row = this.db
        .prepare('UPDATE steps SET lease_expires_at = ? WHERE id = ? RETURNING *')
        .get(this.now() + leaseMs, stepId) as unknown as StepRow;
      return this.view(row);
    });
  }

  succeedStep(stepId: string, attempt: number, output: unknown, actor: string, usage?: UsageReport): JobDetail {
    return this.write(() => {
      let step = this.fencedStep(stepId, attempt);
      if (usage) this.recordUsage(step, usage);
      if (step.state === 'leased') step = this.markRunning(step, actor);
      const input: JobInput = {
        type: 'step_succeeded',
        kind: step.kind,
        input: JSON.parse(step.input),
        output,
        attempt: step.attempt,
        maxAttempts: step.max_attempts,
      };
      this.apply(this.requireJob(step.job_id), input, actor, step, (commands) => {
        // An output the machine rejected is handled by retry_step / fail_step.
        if (commands.some((c) => c.type === 'retry_step' || c.type === 'fail_step')) return;
        this.finishStep(step, 'succeeded', { output, error: null }, actor);
      });
      return this.detail(step.job_id);
    });
  }

  /**
   * Records a failed attempt. With `retryAt` (Claude's usage limit was hit),
   * the attempt doesn't count: the step waits until then and tries again.
   */
  failStep(stepId: string, attempt: number, error: string, actor: string, usage?: UsageReport, retryAt?: number): JobDetail {
    return this.write(() => {
      let step = this.fencedStep(stepId, attempt);
      if (usage) this.recordUsage(step, usage);
      if (retryAt !== undefined) {
        step = this.db
          .prepare('UPDATE steps SET max_attempts = max_attempts + 1 WHERE id = ? RETURNING *')
          .get(step.id) as unknown as StepRow;
      }
      this.failAttempt(step, error, actor);
      if (retryAt !== undefined) {
        const row = this.db
          .prepare(`UPDATE steps SET not_before = ? WHERE id = ? AND state = 'queued' RETURNING *`)
          .get(Math.max(retryAt, this.now()), step.id) as unknown as StepRow | undefined;
        if (row) this.emitStep(row, actor);
      }
      return this.detail(step.job_id);
    });
  }

  // -------------------------------------------------------------------------
  // Approvals: an agent asked for a tool the Mac's rules don't allow alone.
  // -------------------------------------------------------------------------

  /** Records a request and pauses the job in needs_approval. Repeats of the same id change nothing. */
  requestApproval(
    request: { stepId: string; attempt: number; requestId: string; tool: string; input: unknown; reason: string },
    actor: string,
  ): ApprovalView {
    return this.write(() => {
      const existing = this.approvalRow(request.requestId);
      if (existing) return approvalView(existing);
      const step = this.fencedStep(request.stepId, request.attempt);
      this.db
        .prepare(
          `INSERT INTO approvals (id, step_id, attempt, tool, input, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(request.requestId, step.id, step.attempt, request.tool, JSON.stringify(request.input ?? null), request.reason, this.now());
      const job = this.requireJob(step.job_id);
      if (job.state !== 'needs_approval') this.apply(job, { type: 'approval_requested' }, actor, step);
      const row = this.approvalRow(request.requestId)!;
      this.emitApproval(row, actor);
      return approvalView(row);
    });
  }

  /** Your answer. The job goes back to work once nothing else is waiting. */
  decideApproval(jobId: string, approvalId: string, decision: 'allow' | 'deny', note: string | undefined, actor: string): JobDetail {
    return this.write(() => {
      const approval = this.approvalRow(approvalId);
      if (!approval || approval.job_id !== jobId) throw new StoreError('not_found', `no approval ${approvalId} in job ${jobId}`);
      if (approval.decision) throw new StoreError('conflict', `already answered (${approval.decision})`);
      const step = this.requireStep(approval.step_id);
      if (step.attempt !== approval.attempt || step.state !== 'running') {
        throw new StoreError('conflict', 'the step that asked is no longer running');
      }
      this.settleApproval(approval, decision, note ?? null, actor);
      return this.detail(jobId);
    });
  }

  /** Denies requests nobody answered in time. Returns how many. */
  expireApprovals(maxWaitMs: number): number {
    const stale = this.db
      .prepare(`${APPROVAL_SELECT} WHERE a.decision IS NULL AND a.created_at <= ?`)
      .all(this.now() - maxWaitMs) as unknown as ApprovalRow[];
    for (const approval of stale) {
      this.write(() =>
        this.settleApproval(approval, 'deny', `Nobody answered within ${Math.round(maxWaitMs / 60_000)} minutes.`, 'system'),
      );
    }
    return stale.length;
  }

  /** Decided approvals of one attempt, to send again to a reconnecting daemon. */
  decidedApprovals(stepId: string, attempt: number): ApprovalView[] {
    return (
      this.db
        .prepare(`${APPROVAL_SELECT} WHERE a.step_id = ? AND a.attempt = ? AND a.decision IS NOT NULL ORDER BY a.created_at`)
        .all(stepId, attempt) as unknown as ApprovalRow[]
    ).map(approvalView);
  }

  /** Treats every lease that has run out as a failed attempt. Returns how many expired. */
  expireLeases(): number {
    const expired = this.db
      .prepare(`SELECT * FROM steps WHERE state IN ('leased','running') AND lease_expires_at <= ?`)
      .all(this.now()) as unknown as StepRow[];
    for (const step of expired) {
      try {
        this.write(() => this.failAttempt(step, 'lease expired', 'system'));
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        // The job can no longer take this step (should not happen): retire the step.
        this.write(() => this.finishStep(step, 'failed', { output: null, error: `lease expired: ${error.message}` }, 'system'));
      }
    }
    return expired.length;
  }

  /** Steps currently leased to a device (leased or running). */
  openStepsFor(deviceId: string): StepView[] {
    const rows = this.db
      .prepare(`SELECT * FROM steps WHERE lease_device_id = ? AND state IN ('leased','running') ORDER BY created_at`)
      .all(deviceId) as unknown as StepRow[];
    return rows.map((row) => this.view(row));
  }

  /** Who holds a step's lease right now, if anyone. */
  leaseOf(stepId: string): { deviceId: string; attempt: number } | undefined {
    const row = this.db
      .prepare(`SELECT lease_device_id, attempt FROM steps WHERE id = ? AND state IN ('leased','running')`)
      .get(stepId) as { lease_device_id: string | null; attempt: number } | undefined;
    return row?.lease_device_id ? { deviceId: row.lease_device_id, attempt: row.attempt } : undefined;
  }

  /** The Mac folder a job works in, and its branch. */
  workspaceForJob(jobId: string): { projectPath: string; branch: string } {
    const row = this.db
      .prepare('SELECT p.path, j.branch FROM jobs j JOIN projects p ON p.id = j.project_id WHERE j.id = ?')
      .get(jobId) as { path: string; branch: string } | undefined;
    if (!row) throw new StoreError('not_found', `no job ${jobId}`);
    return { projectPath: row.path, branch: row.branch };
  }

  /**
   * Applies a daemon message at most once. The message id is recorded in the
   * same transaction as its effect, so a resent message (same id) is answered
   * with the original outcome instead of being applied again. A refusal
   * (StoreError) is final: its partial writes are rolled back, but the refusal
   * itself is recorded so the resend gets the same answer.
   */
  handleOnce<T>(deviceId: string, messageId: string, fn: () => T): HandleOutcome<T> {
    return this.write(() => {
      const previous = this.db
        .prepare('SELECT outcome FROM inbox WHERE device_id = ? AND message_id = ?')
        .get(deviceId, messageId) as { outcome: string | null } | undefined;
      if (previous) return { duplicate: true, ok: previous.outcome === null, code: previous.outcome ?? undefined };

      const mark = this.pending.length;
      this.db.exec('SAVEPOINT handle_once');
      let outcome: HandleOutcome<T>;
      try {
        outcome = { duplicate: false, ok: true, value: fn() };
        this.db.exec('RELEASE handle_once');
      } catch (error) {
        this.db.exec('ROLLBACK TO handle_once');
        this.db.exec('RELEASE handle_once');
        if (!(error instanceof StoreError)) throw error;
        this.pending.length = mark;
        outcome = { duplicate: false, ok: false, code: error.code, error: error.message };
      }
      this.db
        .prepare('INSERT INTO inbox (device_id, message_id, received_at, outcome) VALUES (?, ?, ?, ?)')
        .run(deviceId, messageId, this.now(), outcome.ok ? null : (outcome.code ?? 'error'));
      return outcome;
    });
  }

  /** Forgets handled message ids older than `ageMs` (resends never arrive that late). */
  pruneInbox(ageMs: number): number {
    return Number(this.db.prepare('DELETE FROM inbox WHERE received_at < ?').run(this.now() - ageMs).changes);
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  /** The newest event's seq (0 when there are none). */
  latestEventSeq(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }).seq;
  }

  eventsAfter(seq: number, limit = 500): RelayEventV2[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?')
      .all(seq, limit) as unknown as Array<{ seq: number; type: string; actor: string; payload: string; created_at: number }>;
    return rows.map((row) => toEvent(row.seq, row.type, row.actor, row.created_at, JSON.parse(row.payload)));
  }

  // -------------------------------------------------------------------------
  // Chats: one agent on one machine, no project, no tools. Each reply is a
  // "turn" (an assistant message) handed to the chat's machine; one at a time.
  // -------------------------------------------------------------------------

  createChat(body: CreateChatBody, actor: string): ChatDetail {
    return this.write(() => {
      const deviceId = body.deviceId ?? soleActiveDevice(this.db);
      if (!deviceId) throw new StoreError('invalid', 'Pick the machine to chat on.');
      const device = this.db.prepare('SELECT revoked_at FROM devices WHERE id = ?').get(deviceId) as { revoked_at: number | null } | undefined;
      if (!device) throw new StoreError('not_found', `no device ${deviceId}`);
      if (device.revoked_at !== null) throw new StoreError('conflict', 'That machine was revoked.');
      const machine = machineAgents(this.db, deviceId);
      const capabilities = machine.agents ? { os: machine.os ?? '', arch: machine.arch ?? '', agents: machine.agents } : null;
      const offered = machine.agents?.find((a) => a.id === body.agent.agent);
      const problem =
        whyNot(body.agent, capabilities, machine.settings.localEnabled) ??
        (offered && !offered.available ? `${offered.label} isn't available on this machine${offered.reason ? `: ${offered.reason}` : ''}` : undefined);
      if (problem) throw new StoreError('invalid', problem.charAt(0).toUpperCase() + problem.slice(1));
      const now = this.now();
      const id = ulid(now);
      const title = body.text.replace(/\s+/g, ' ').trim().slice(0, 80);
      const row = this.db
        .prepare('INSERT INTO chats (id, device_id, agent, model, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *')
        .get(id, deviceId, body.agent.agent, body.agent.model ?? null, title, now, now) as unknown as ChatRow;
      this.addTurn(row, body.text, actor);
      return this.chatDetail(id);
    });
  }

  sendChatMessage(chatId: string, text: string, actor: string): ChatDetail {
    return this.write(() => {
      const chat = this.requireChat(chatId);
      if (this.openTurn(chatId)) throw new StoreError('conflict', 'Wait for the reply before sending another message.');
      this.addTurn(chat, text, actor);
      return this.chatDetail(chatId);
    });
  }

  /** Sends the same message again after a failed reply. */
  retryChatTurn(chatId: string, turnId: string, actor: string): ChatDetail {
    return this.write(() => {
      this.requireChat(chatId);
      const turn = this.db.prepare("SELECT * FROM chat_messages WHERE id = ? AND chat_id = ? AND role = 'assistant'").get(turnId, chatId) as
        | ChatMessageRow
        | undefined;
      if (!turn) throw new StoreError('not_found', `no reply ${turnId}`);
      if (turn.state !== 'failed' && turn.state !== 'cancelled') throw new StoreError('conflict', 'Only a failed reply can be tried again.');
      if (this.openTurn(chatId)) throw new StoreError('conflict', 'A reply is already on its way.');
      const row = this.db
        .prepare(
          `UPDATE chat_messages SET state = 'queued', text = '', error = NULL, device_id = NULL, started_at = NULL, updated_at = ?
            WHERE id = ? RETURNING *`,
        )
        .get(this.now(), turnId) as unknown as ChatMessageRow;
      this.emitMessage(row, actor);
      this.touchChat(chatId, actor);
      return this.chatDetail(chatId);
    });
  }

  /** Returns the replies machines were writing, so they can be told to stop. */
  deleteChat(chatId: string, actor: string): Array<{ turnId: string; deviceId: string }> {
    return this.write(() => {
      this.requireChat(chatId);
      const now = this.now();
      const running = this.db
        .prepare("UPDATE chat_messages SET state = 'cancelled', updated_at = ? WHERE chat_id = ? AND state IN ('queued','running') RETURNING *")
        .all(now, chatId) as unknown as ChatMessageRow[];
      for (const row of running) this.emitMessage(row, actor);
      const chat = this.db.prepare('UPDATE chats SET deleted_at = ?, updated_at = ? WHERE id = ? RETURNING *').get(now, now, chatId) as unknown as ChatRow;
      this.emitChat(chat, actor);
      return running.filter((r) => r.device_id).map((r) => ({ turnId: r.id, deviceId: r.device_id! }));
    });
  }

  listChats(limit = 100): ChatView[] {
    const rows = this.db
      .prepare('SELECT * FROM chats WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as ChatRow[];
    return rows.map((row) => this.chatView(row));
  }

  getChat(chatId: string): ChatDetail | undefined {
    const row = this.db.prepare('SELECT * FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId) as ChatRow | undefined;
    return row ? this.chatDetail(chatId) : undefined;
  }

  /** The next reply this machine should write, if any (one at a time per machine). */
  claimChatTurn(deviceId: string): ChatTurn | undefined {
    return this.write(() => {
      const busy = this.db
        .prepare("SELECT 1 FROM chat_messages WHERE role = 'assistant' AND state = 'running' AND device_id = ?")
        .get(deviceId);
      if (busy) return undefined;
      const now = this.now();
      const row = this.db
        .prepare(
          `UPDATE chat_messages SET state = 'running', device_id = ?, started_at = ?, updated_at = ?
            WHERE id = (
              SELECT m.id FROM chat_messages m JOIN chats c ON c.id = m.chat_id
               WHERE m.role = 'assistant' AND m.state = 'queued' AND c.deleted_at IS NULL AND c.device_id = ?
               ORDER BY m.created_at LIMIT 1)
            RETURNING *`,
        )
        .get(deviceId, now, now, deviceId) as unknown as ChatMessageRow | undefined;
      if (!row) return undefined;
      this.emitMessage(row, `device:${deviceId}`);
      const chat = this.requireChat(row.chat_id);
      const prompt = this.db
        .prepare("SELECT text FROM chat_messages WHERE chat_id = ? AND role = 'user' AND seq < ? ORDER BY seq DESC LIMIT 1")
        .get(row.chat_id, row.seq) as { text: string };
      return {
        turnId: row.id,
        chatId: row.chat_id,
        agent: { agent: chat.agent, ...(chat.model ? { model: chat.model } : {}) },
        prompt: prompt.text,
        ...(chat.resume_id ? { resumeId: chat.resume_id } : {}),
      };
    });
  }

  /**
   * The reply so far. Kept in memory and published live, never written to the
   * database (the finished reply is). Ignored unless this machine is writing that turn.
   */
  chatProgress(deviceId: string, turnId: string, text: string): void {
    const row = this.db
      .prepare("SELECT chat_id FROM chat_messages WHERE id = ? AND state = 'running' AND device_id = ?")
      .get(turnId, deviceId) as { chat_id: string } | undefined;
    if (!row) return;
    this.streaming.set(turnId, text);
    this.pending.push({
      seq: this.latestEventSeq(),
      type: 'chat.message.progress',
      actor: `device:${deviceId}`,
      at: this.now(),
      chatId: row.chat_id,
      messageId: turnId,
      text,
    });
    if (!this.db.isTransaction) this.flush();
  }

  finishChatTurn(deviceId: string, result: ChatResult): void {
    this.write(() => {
      const turn = this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(result.turnId) as ChatMessageRow | undefined;
      if (!turn) throw new StoreError('not_found', `no reply ${result.turnId}`);
      if (turn.state !== 'running' || turn.device_id !== deviceId) throw new StoreError('stale_attempt', 'That reply is no longer expected from this machine.');
      const now = this.now();
      const usage = result.usage;
      const row = this.db
        .prepare(
          `UPDATE chat_messages SET state = ?, text = ?, error = ?, device_id = NULL, updated_at = ?,
                  input_tokens = ?, output_tokens = ?, cost_usd = ?
            WHERE id = ? RETURNING *`,
        )
        .get(
          result.outcome === 'succeeded' ? 'done' : 'failed',
          result.outcome === 'succeeded' ? result.text : (this.streaming.get(turn.id) ?? turn.text),
          result.outcome === 'failed' ? result.error : null,
          now,
          usage?.inputTokens ?? null,
          usage?.outputTokens ?? null,
          usage?.costUsd ?? null,
          turn.id,
        ) as unknown as ChatMessageRow;
      if (result.outcome === 'succeeded' && result.resumeId) {
        this.db.prepare('UPDATE chats SET resume_id = ? WHERE id = ?').run(result.resumeId, turn.chat_id);
      }
      this.emitMessage(row, `device:${deviceId}`);
      this.touchChat(turn.chat_id, `device:${deviceId}`);
    });
  }

  /** Replies a machine was writing when it went away, or that took too long, fail (you can send them again). */
  failChatTurns(filter: { deviceId?: string; startedBefore?: number }, reason: string): number {
    return this.write(() => {
      const rows = this.db
        .prepare(
          `UPDATE chat_messages SET state = 'failed', error = ?, device_id = NULL, updated_at = ?
            WHERE role = 'assistant' AND state = 'running'
              AND (? IS NULL OR device_id = ?) AND (? IS NULL OR started_at < ?)
            RETURNING *`,
        )
        .all(reason, this.now(), filter.deviceId ?? null, filter.deviceId ?? null, filter.startedBefore ?? null, filter.startedBefore ?? null) as unknown as ChatMessageRow[];
      for (const row of rows) {
        const partial = this.streaming.get(row.id);
        if (partial) {
          this.db.prepare('UPDATE chat_messages SET text = ? WHERE id = ?').run(partial, row.id);
          row.text = partial;
        }
        this.emitMessage(row, 'relay');
      }
      return rows.length;
    });
  }

  private addTurn(chat: ChatRow, text: string, actor: string): void {
    const now = this.now();
    const { next } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM chat_messages WHERE chat_id = ?').get(chat.id) as { next: number };
    const insert = this.db.prepare(
      'INSERT INTO chat_messages (id, chat_id, seq, role, text, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *',
    );
    const user = insert.get(ulid(now), chat.id, next, 'user', text, 'done', now, now) as unknown as ChatMessageRow;
    const reply = insert.get(ulid(now), chat.id, next + 1, 'assistant', '', 'queued', now, now) as unknown as ChatMessageRow;
    this.emitMessage(user, actor);
    this.emitMessage(reply, actor);
    this.touchChat(chat.id, actor);
  }

  private touchChat(chatId: string, actor: string): void {
    const row = this.db.prepare('UPDATE chats SET updated_at = ? WHERE id = ? RETURNING *').get(this.now(), chatId) as unknown as ChatRow;
    this.emitChat(row, actor);
  }

  private openTurn(chatId: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM chat_messages WHERE chat_id = ? AND role = 'assistant' AND state IN ('queued','running')").get(chatId),
    );
  }

  private requireChat(chatId: string): ChatRow {
    const row = this.db.prepare('SELECT * FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId) as ChatRow | undefined;
    if (!row) throw new StoreError('not_found', `no chat ${chatId}`);
    return row;
  }

  private chatView(row: ChatRow): ChatView {
    return {
      id: row.id,
      deviceId: row.device_id,
      agent: row.agent,
      model: row.model,
      title: row.title,
      busy: this.openTurn(row.id),
      deleted: row.deleted_at !== null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private chatDetail(chatId: string): ChatDetail {
    const row = this.db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId) as unknown as ChatRow;
    const messages = this.db.prepare('SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY seq').all(chatId) as unknown as ChatMessageRow[];
    return { ...this.chatView(row), messages: messages.map((m) => this.withStreamed(chatMessageView(m))) };
  }

  private emitChat(row: ChatRow, actor: string): void {
    this.emit('chat.upsert', actor, null, null, { chat: this.chatView(row) });
  }

  private emitMessage(row: ChatMessageRow, actor: string): void {
    if (row.state !== 'running') this.streaming.delete(row.id);
    this.emit('chat.message.upsert', actor, null, null, { message: this.withStreamed(chatMessageView(row)) });
  }

  private withStreamed(view: ChatMessageView): ChatMessageView {
    const text = view.state === 'running' ? this.streaming.get(view.id) : undefined;
    return text === undefined ? view : { ...view, text };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Runs `fn` in a transaction and publishes its events once committed. */
  private write<T>(fn: () => T): T {
    const outer = this.db.isTransaction;
    try {
      const result = transaction(this.db, fn);
      if (!outer) this.flush();
      return result;
    } catch (error) {
      if (!outer) this.pending = [];
      throw error;
    }
  }

  private flush(): void {
    const events = this.pending;
    this.pending = [];
    for (const event of events) {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // One broken subscriber must not affect the others or the writer.
        }
      }
    }
  }

  /** Asks the state machine, then saves the new job state and runs its commands. */
  private apply(
    job: JobRow,
    input: JobInput,
    actor: string,
    step?: StepRow,
    beforeCommands?: (commands: Command[]) => void,
  ): void {
    const decision = decide(snapshot(job), input);
    if (!decision.ok) throw new StoreError('conflict', decision.reason);
    beforeCommands?.(decision.commands);
    this.saveJob(job, decision.next, actor);
    for (const command of decision.commands) this.run(command, job.id, actor, step);
  }

  private run(command: Command, jobId: string, actor: string, step: StepRow | undefined): void {
    const now = this.now();
    switch (command.type) {
      case 'enqueue_step': {
        const { next } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM steps WHERE job_id = ?').get(jobId) as {
          next: number;
        };
        const row = this.db
          .prepare(
            `INSERT INTO steps (id, job_id, seq, kind, state, max_attempts, input, created_at)
             VALUES (?, ?, ?, ?, 'queued', ?, ?, ?) RETURNING *`,
          )
          .get(ulid(now), jobId, next, command.kind, MAX_ATTEMPTS, JSON.stringify(command.input), now) as unknown as StepRow;
        this.emitStep(row, actor);
        return;
      }
      case 'retry_step': {
        if (!step) throw new Error('retry_step needs a step');
        this.closeApprovals(step.id, actor);
        const row = this.db
          .prepare(
            `UPDATE steps SET state = 'queued', lease_device_id = NULL, lease_expires_at = NULL,
                    started_at = NULL, output = NULL, error = ?
              WHERE id = ? RETURNING *`,
          )
          .get(command.error, step.id) as unknown as StepRow;
        this.emitStep(row, actor);
        return;
      }
      case 'fail_step':
        if (!step) throw new Error('fail_step needs a step');
        this.closeApprovals(step.id, actor);
        this.finishStep(step, 'failed', { output: null, error: command.error }, actor);
        return;
      case 'cancel_open_steps': {
        const rows = this.db
          .prepare(
            `UPDATE steps SET state = 'cancelled', lease_device_id = NULL, lease_expires_at = NULL, finished_at = ?
              WHERE job_id = ? AND state IN ${OPEN_STEP_STATES} RETURNING *`,
          )
          .all(now, jobId) as unknown as StepRow[];
        for (const row of rows) {
          this.closeApprovals(row.id, actor);
          this.emitStep(row, actor);
        }
        return;
      }
    }
  }

  private approvalRow(id: string): ApprovalRow | undefined {
    return this.db.prepare(`${APPROVAL_SELECT} WHERE a.id = ?`).get(id) as unknown as ApprovalRow | undefined;
  }

  private settleApproval(approval: ApprovalRow, decision: 'allow' | 'deny', note: string | null, actor: string): void {
    this.db
      .prepare('UPDATE approvals SET decision = ?, note = ?, decided_by = ?, decided_at = ? WHERE id = ?')
      .run(decision, note, actor, this.now(), approval.id);
    this.emitApproval(this.approvalRow(approval.id)!, actor);
    const job = this.requireJob(approval.job_id);
    const stillWaiting = this.db
      .prepare(`${APPROVAL_SELECT} WHERE s.job_id = ? AND a.decision IS NULL`)
      .all(approval.job_id).length;
    if (job.state === 'needs_approval' && !stillWaiting) this.apply(job, { type: 'approval_resolved' }, actor);
  }

  /** A step's attempt ended: whatever it was still asking about is moot. */
  private closeApprovals(stepId: string, actor: string): void {
    const open = this.db
      .prepare(`${APPROVAL_SELECT} WHERE a.step_id = ? AND a.decision IS NULL`)
      .all(stepId) as unknown as ApprovalRow[];
    for (const approval of open) {
      this.db
        .prepare(`UPDATE approvals SET decision = 'deny', note = ?, decided_by = 'system', decided_at = ? WHERE id = ?`)
        .run('The step ended before an answer.', this.now(), approval.id);
      this.emitApproval(this.approvalRow(approval.id)!, actor);
    }
  }

  private emitApproval(row: ApprovalRow, actor: string): void {
    this.emit('approval.upsert', actor, row.job_id, row.step_id, { approval: approvalView(row) });
  }

  private failAttempt(step: StepRow, error: string, actor: string): void {
    const input: JobInput = {
      type: 'step_failed',
      kind: step.kind,
      error,
      attempt: step.attempt,
      maxAttempts: step.max_attempts,
    };
    this.apply(this.requireJob(step.job_id), input, actor, step);
  }

  private markRunning(step: StepRow, actor: string): StepRow {
    this.apply(this.requireJob(step.job_id), { type: 'step_started', kind: step.kind }, actor, step);
    const row = this.db
      .prepare(`UPDATE steps SET state = 'running', started_at = ? WHERE id = ? RETURNING *`)
      .get(this.now(), step.id) as unknown as StepRow;
    this.emitStep(row, actor);
    return row;
  }

  private finishStep(step: StepRow, state: 'succeeded' | 'failed', result: { output: unknown; error: string | null }, actor: string): void {
    const row = this.db
      .prepare(
        `UPDATE steps SET state = ?, output = ?, error = ?, finished_at = ?, lease_device_id = NULL, lease_expires_at = NULL
          WHERE id = ? RETURNING *`,
      )
      .get(
        state,
        result.output === null || result.output === undefined ? null : JSON.stringify(result.output),
        result.error,
        this.now(),
        step.id,
      ) as unknown as StepRow;
    this.emitStep(row, actor);
  }

  private saveJob(job: JobRow, next: JobSnapshot, actor: string): void {
    if (sameSnapshot(snapshot(job), next)) return;
    const row = this.db
      .prepare(
        `UPDATE jobs SET state = ?, paused_from = ?, rework_count = ?, plan = ?, task_index = ?, error = ?,
                version = version + 1, updated_at = ?
          WHERE id = ? AND version = ? RETURNING *`,
      )
      .get(
        next.state,
        next.pausedFrom,
        next.reworkCount,
        next.plan ? JSON.stringify(next.plan) : null,
        next.taskIndex,
        next.error,
        this.now(),
        job.id,
        job.version,
      ) as unknown as JobRow | undefined;
    if (!row) throw new StoreError('conflict', 'job changed while this request was running; try again');
    this.emitJob(row, actor);
  }

  private fencedStep(stepId: string, attempt: number): StepRow {
    const step = this.requireStep(stepId);
    if (step.attempt !== attempt || (step.state !== 'leased' && step.state !== 'running')) {
      throw new StoreError(
        'stale_attempt',
        `attempt ${attempt} is no longer current (step is ${step.state}, attempt ${step.attempt})`,
      );
    }
    return step;
  }

  private jobRow(id: string): JobRow | undefined {
    return this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as unknown as JobRow | undefined;
  }

  private requireJob(id: string): JobRow {
    const row = this.jobRow(id);
    if (!row) throw new StoreError('not_found', `no job ${id}`);
    return row;
  }

  private requireStep(id: string): StepRow {
    const row = this.db.prepare('SELECT * FROM steps WHERE id = ?').get(id) as unknown as StepRow | undefined;
    if (!row) throw new StoreError('not_found', `no step ${id}`);
    return row;
  }

  private detail(jobId: string): JobDetail {
    const job = jobView(this.requireJob(jobId));
    const steps = this.db.prepare('SELECT * FROM steps WHERE job_id = ? ORDER BY seq').all(jobId) as unknown as StepRow[];
    const { projectPath } = this.workspaceForJob(jobId);
    const approvals = this.db
      .prepare(`${APPROVAL_SELECT} WHERE s.job_id = ? ORDER BY a.created_at`)
      .all(jobId) as unknown as ApprovalRow[];
    return {
      ...job,
      steps: steps.map((row) => this.view(row)),
      approvals: approvals.map(approvalView),
      projectPath,
      mergeCommand: job.state === 'done' ? mergeCommand(projectPath, job.branch) : null,
    };
  }

  private view(row: StepRow): StepView {
    const usage = this.db
      .prepare(
        `SELECT COUNT(*) AS n, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cost_usd) AS cost
           FROM usage WHERE step_id = ?`,
      )
      .get(row.id) as { n: number; input: number | null; output: number | null; cost: number | null };
    const total: StepUsage | null = usage.n
      ? { inputTokens: usage.input ?? 0, outputTokens: usage.output ?? 0, costUsd: usage.cost ?? 0 }
      : null;
    return stepView(row, total);
  }

  private recordUsage(step: StepRow, usage: UsageReport): void {
    this.db
      .prepare(
        `INSERT INTO usage (step_id, attempt, agent, model, input_tokens, output_tokens, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(step.id, step.attempt, usage.agent ?? step.agent, usage.model, usage.inputTokens, usage.outputTokens, usage.costUsd, this.now());
  }

  private emitJob(row: JobRow, actor: string): void {
    this.emit('job.upsert', actor, row.id, null, { job: jobView(row) });
  }

  private emitStep(row: StepRow, actor: string): void {
    this.emit('step.upsert', actor, row.job_id, row.id, { step: this.view(row) });
  }

  private emit(type: RelayEventV2['type'], actor: string, jobId: string | null, stepId: string | null, payload: object): void {
    const now = this.now();
    const { seq } = this.db
      .prepare('INSERT INTO events (job_id, step_id, type, actor, payload, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq')
      .get(jobId, stepId, type, actor, JSON.stringify(payload), now) as { seq: number };
    this.pending.push(toEvent(seq, type, actor, now, payload));
  }
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

function snapshot(row: JobRow): JobSnapshot {
  return {
    state: row.state,
    pausedFrom: row.paused_from,
    autopilot: row.autopilot === 1,
    reworkCount: row.rework_count,
    plan: row.plan ? JSON.parse(row.plan) : null,
    taskIndex: row.task_index,
    error: row.error,
    prompt: row.prompt,
  };
}

function sameSnapshot(a: JobSnapshot, b: JobSnapshot): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function projectView(row: ProjectRow): ProjectView {
  return { id: row.id, name: row.name, path: row.path, deviceId: row.device_id, createdAt: row.created_at };
}

function jobView(row: JobRow): JobView {
  return {
    id: row.id,
    projectId: row.project_id,
    prompt: row.prompt,
    state: row.state,
    pausedFrom: row.paused_from,
    autopilot: row.autopilot === 1,
    agents: row.agents ? (JSON.parse(row.agents) as RoleChoices) : null,
    branch: row.branch,
    reworkCount: row.rework_count,
    plan: row.plan ? JSON.parse(row.plan) : null,
    taskIndex: row.task_index,
    error: row.error,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function stepView(row: StepRow, usage: StepUsage | null): StepView {
  return {
    id: row.id,
    jobId: row.job_id,
    seq: row.seq,
    kind: row.kind,
    state: row.state,
    agent: row.agent,
    model: row.model,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    input: JSON.parse(row.input),
    output: row.output === null ? null : JSON.parse(row.output),
    error: row.error,
    usage,
    leaseDeviceId: row.lease_device_id,
    leaseExpiresAt: row.lease_expires_at,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    notBefore: row.not_before,
  };
}

function approvalView(row: ApprovalRow): ApprovalView {
  return {
    id: row.id,
    jobId: row.job_id,
    stepId: row.step_id,
    attempt: row.attempt,
    tool: row.tool,
    input: JSON.parse(row.input),
    reason: row.reason,
    decision: row.decision,
    note: row.note,
    decidedBy: row.decided_by,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

/** The branch a job's commits go to, e.g. relay/0b8q2x7kfa. */
export function branchFor(jobId: string): string {
  return `relay/${jobId.slice(-10).toLowerCase()}`;
}

/** What to paste in Terminal to take a finished job's work. */
export function mergeCommand(projectPath: string, branch: string): string {
  const quote = (value: string) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);
  const folder = projectPath.startsWith('~/') ? `~/${quote(projectPath.slice(2))}` : quote(projectPath);
  return `cd ${folder} && git merge --no-ff --no-edit ${branch} && git branch -d ${branch}`;
}

interface ChatRow {
  id: string;
  device_id: string | null;
  agent: string;
  model: string | null;
  title: string;
  resume_id: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface ChatMessageRow {
  id: string;
  chat_id: string;
  seq: number;
  role: 'user' | 'assistant';
  text: string;
  state: ChatMessageState;
  error: string | null;
  device_id: string | null;
  started_at: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  created_at: number;
  updated_at: number;
}

function chatMessageView(row: ChatMessageRow): ChatMessageView {
  return {
    id: row.id,
    chatId: row.chat_id,
    seq: row.seq,
    role: row.role,
    text: row.text,
    state: row.state,
    error: row.error,
    usage: row.input_tokens === null ? null : { inputTokens: row.input_tokens, outputTokens: row.output_tokens ?? 0, costUsd: row.cost_usd ?? 0 },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function soleActiveDevice(db: Db): string | undefined {
  const rows = db.prepare('SELECT id FROM devices WHERE revoked_at IS NULL LIMIT 2').all() as Array<{ id: string }>;
  return rows.length === 1 ? rows[0]!.id : undefined;
}

function toEvent(seq: number, type: string, actor: string, at: number, payload: Record<string, unknown> | object): RelayEventV2 {
  return { seq, type, actor, at, ...payload } as RelayEventV2;
}
