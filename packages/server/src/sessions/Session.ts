import { randomUUID } from 'node:crypto';
import type {
  ApprovalDecision,
  RememberScope,
  ApprovalItem,
  AssistantMessageItem,
  SessionDetail,
  SessionStatus,
  SessionSummary,
  ToolCallItem,
  TranscriptItem,
} from '@relay/protocol';
import type { AgentBackend, AgentProcess, BackendEvent, DelegationAccess, RateLimitInfo } from '../backends/types.js';
import { isDelegationToolName } from '../delegation/policy.js';
import { matchesRule, ruleFor, sameRule } from './autoAllow.js';
import { summarizeTool, truncate } from './toolSummary.js';

/** What gets written to disk so sessions survive a server restart. */
export interface StoredSession {
  summary: SessionSummary;
  items: TranscriptItem[];
  resumeId?: string;
}

export interface SessionCallbacks {
  onSessionChanged(session: SessionSummary): void;
  onItemChanged(sessionId: string, item: TranscriptItem): void;
  /** MCP access for sessions that may delegate. Called each time the agent process starts. */
  delegationAccess?(session: Session): DelegationAccess | undefined;
  /** Tokens just used by this session's agent. */
  onUsage?(session: SessionSummary, delta: { inputTokens: number; outputTokens: number; costUsd: number }): void;
  onRateLimit?(info: RateLimitInfo): void;
}

/** How one turn ended, for callers that wait on it (delegation). */
export interface TurnOutcome {
  ok: boolean;
  error?: string;
  /** The agent's last message in this turn. */
  text: string;
  /** Files the agent created or edited in this turn. */
  changes: FileChange[];
}

export interface FileChange {
  path: string;
  tool: string;
  /** Compact before/after for edits, or the start of a written file. */
  detail: string;
}

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

const STREAM_PUBLISH_INTERVAL_MS = 80;
const MAX_TOOL_OUTPUT = 4000;

/**
 * One conversation with one agent. Owns the transcript and status, starts the
 * backend process on demand (resuming it after restarts), and converts
 * `BackendEvent`s into protocol items.
 */
export class Session {
  private summary: SessionSummary;
  private readonly items: TranscriptItem[];
  private readonly itemIndex = new Map<string, number>();
  private process: AgentProcess | undefined;
  private resumeId: string | undefined;
  private turnActive = false;
  private stopped = false;
  private readonly approvalRequests = new Map<string, string>(); // item id -> backend request id
  private readonly throttled = new Map<string, NodeJS.Timeout>();
  private turnWaiters: Array<(outcome: Omit<TurnOutcome, 'text' | 'changes'>) => void> = [];

  constructor(
    private readonly backend: AgentBackend,
    stored: StoredSession,
    private readonly callbacks: SessionCallbacks,
  ) {
    this.summary = stored.summary;
    this.items = stored.items;
    this.items.forEach((item, index) => this.itemIndex.set(item.id, index));
    this.resumeId = stored.resumeId;
  }

  static create(
    backend: AgentBackend,
    options: { workdir: string; title?: string; parentId?: string; delegateTo?: string },
    callbacks: SessionCallbacks,
  ): Session {
    const now = new Date().toISOString();
    return new Session(
      backend,
      {
        summary: {
          id: randomUUID(),
          title: options.title?.trim() || 'New session',
          backend: backend.id,
          backendLabel: backend.label,
          backendIsLocal: backend.isLocal,
          workdir: options.workdir,
          parentId: options.parentId,
          delegateTo: options.delegateTo,
          usage: { inputTokens: 0, outputTokens: 0 },
          autoAllow: [],
          status: 'idle',
          pendingApprovals: 0,
          preview: '',
          createdAt: now,
          updatedAt: now,
        },
        items: [],
      },
      callbacks,
    );
  }

  /** Restore a session from disk. Live processes don't survive restarts, so it starts idle. */
  static restore(backend: AgentBackend, stored: StoredSession, callbacks: SessionCallbacks): Session {
    for (const item of stored.items) {
      if (item.kind === 'approval' && item.status === 'pending') item.status = 'cancelled';
      if (item.kind === 'assistant') item.streaming = false;
      if (item.kind === 'tool' && item.status === 'running') item.status = 'error';
    }
    for (const item of stored.items) {
      if (item.kind === 'delegation' && (item.status === 'running' || item.status === 'awaiting_input')) {
        item.status = 'cancelled';
      }
    }
    const status: SessionStatus = stored.summary.status === 'stopped' ? 'stopped' : 'idle';
    // Fill fields added after v0.1 so older saved sessions keep loading.
    const summary: SessionSummary = {
      ...stored.summary,
      backendLabel: stored.summary.backendLabel ?? backend.label,
      backendIsLocal: stored.summary.backendIsLocal ?? backend.isLocal,
      usage: stored.summary.usage ?? { inputTokens: 0, outputTokens: 0 },
      autoAllow: stored.summary.autoAllow ?? [],
      status,
      pendingApprovals: 0,
    };
    return new Session(backend, { ...stored, summary }, callbacks);
  }

  get id(): string {
    return this.summary.id;
  }

  getSummary(): SessionSummary {
    return this.summary;
  }

  getDetail(): SessionDetail {
    return { session: this.summary, items: [...this.items] };
  }

  toStored(): StoredSession {
    return { summary: this.summary, items: this.items, resumeId: this.resumeId };
  }

  get isBusy(): boolean {
    return ['starting', 'running', 'awaiting_input'].includes(this.summary.status);
  }

  findItem(id: string): TranscriptItem | undefined {
    return this.find(id);
  }

  /** Add or update an item produced outside the agent (e.g. a delegation card). */
  upsertItem(item: TranscriptItem): void {
    this.upsert(item);
  }

  /**
   * Send an instruction and resolve when the agent finishes that turn.
   * Used by delegation to run a worker to completion.
   */
  sendAndWait(text: string): Promise<TurnOutcome> {
    const start = this.items.length;
    const done = new Promise<Omit<TurnOutcome, 'text' | 'changes'>>((resolve) => this.turnWaiters.push(resolve));
    this.send(text);
    return done.then((outcome) => ({ ...outcome, text: this.lastAssistantText(start), changes: this.changesSince(start) }));
  }

  private lastAssistantText(start: number): string {
    for (let i = this.items.length - 1; i >= start; i--) {
      const item = this.items[i];
      if (item?.kind === 'assistant' && item.text.trim()) return item.text;
    }
    return '';
  }

  private changesSince(start: number): FileChange[] {
    const changes: FileChange[] = [];
    for (const item of this.items.slice(start)) {
      if (item.kind !== 'tool' || item.status !== 'ok' || !EDIT_TOOLS.has(item.toolName)) continue;
      const input = (item.input ?? {}) as Record<string, unknown>;
      const path = String(input.file_path ?? input.notebook_path ?? item.summary);
      changes.push({ path, tool: item.toolName, detail: describeChange(item.toolName, input) });
    }
    return changes;
  }

  private resolveTurnWaiters(outcome: Omit<TurnOutcome, 'text' | 'changes'>): void {
    const waiters = this.turnWaiters;
    this.turnWaiters = [];
    for (const resolve of waiters) resolve(outcome);
  }

  // -------------------------------------------------------------------------
  // Commands from clients
  // -------------------------------------------------------------------------

  send(text: string): void {
    if (this.summary.title === 'New session') this.summary.title = truncate(text.replace(/\s+/g, ' '), 60);
    this.stopped = false;
    this.upsert({ kind: 'user', id: randomUUID(), at: now(), text });
    this.ensureProcess().send(text);
    this.turnActive = true;
    this.refreshStatus();
  }

  decide(itemId: string, decision: ApprovalDecision, message?: string, remember?: RememberScope): boolean {
    const item = this.find(itemId);
    const requestId = this.approvalRequests.get(itemId);
    if (item?.kind !== 'approval' || item.status !== 'pending' || !requestId || !this.process) return false;
    this.approvalRequests.delete(itemId);
    this.process.decide(requestId, decision, message);
    this.upsert({ ...item, status: decision === 'allow' ? 'allowed' : 'denied', decidedAt: now() });
    if (decision === 'allow' && remember) this.addRule(ruleFor(item.toolName, item.input, remember));
    this.refreshStatus();
    return true;
  }

  removeRule(ruleId: string): boolean {
    const rules = this.summary.autoAllow.filter((rule) => rule.id !== ruleId);
    if (rules.length === this.summary.autoAllow.length) return false;
    this.summary = { ...this.summary, autoAllow: rules };
    this.touch();
    this.callbacks.onSessionChanged(this.summary);
    return true;
  }

  private addRule(rule: (typeof this.summary.autoAllow)[number]): void {
    if (this.summary.autoAllow.some((existing) => sameRule(existing, rule))) return;
    this.summary = { ...this.summary, autoAllow: [...this.summary.autoAllow, rule] };
    // Anything else already waiting that the new rule covers is approved too.
    for (const [itemId, requestId] of [...this.approvalRequests]) {
      const pending = this.find(itemId);
      if (pending?.kind === 'approval' && matchesRule(rule, pending.toolName, pending.input)) {
        this.approvalRequests.delete(itemId);
        this.process?.decide(requestId, 'allow');
        this.upsert({ ...pending, status: 'allowed', autoAllowed: true, decidedAt: now() });
      }
    }
  }

  interrupt(): void {
    this.process?.interrupt();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const process = this.process;
    this.process = undefined;
    await process?.stop();
    this.turnActive = false;
    this.cancelPendingApprovals();
    this.refreshStatus();
    this.resolveTurnWaiters({ ok: false, error: 'Session stopped' });
  }

  // -------------------------------------------------------------------------
  // Backend events
  // -------------------------------------------------------------------------

  private ensureProcess(): AgentProcess {
    if (this.process) return this.process;
    this.setStatus('starting');
    const delegation = this.summary.delegateTo ? this.callbacks.delegationAccess?.(this) : undefined;
    const process = this.backend.start(
      { workdir: this.summary.workdir, resumeId: this.resumeId, delegation },
      (event) => {
        // Ignore late events from a process we've already replaced or stopped.
        if (this.process === process) this.handle(event);
      },
    );
    this.process = process;
    return process;
  }

  private handle(event: BackendEvent): void {
    switch (event.type) {
      case 'ready':
        if (event.resumeId) this.resumeId = event.resumeId;
        this.refreshStatus();
        break;

      case 'turn.started':
        this.turnActive = true;
        this.refreshStatus();
        break;

      case 'text.delta': {
        const item = this.assistantItem(event.messageId);
        this.upsert({ ...item, text: item.text + event.text, streaming: true }, { throttle: true });
        break;
      }

      case 'text.done': {
        const item = this.assistantItem(event.messageId);
        this.upsert({ ...item, text: event.text, streaming: false });
        this.setPreview(stripMarkdown(event.text));
        break;
      }

      case 'tool.started': {
        // Delegation tool calls are shown as delegation cards instead.
        if (isDelegationToolName(event.toolName)) break;
        const item: ToolCallItem = {
          kind: 'tool',
          id: `tool-${event.toolUseId}`,
          at: now(),
          toolName: event.toolName,
          summary: summarizeTool(event.toolName, event.input),
          input: event.input,
          status: 'running',
        };
        this.upsert(item);
        this.setPreview(`${event.toolName}: ${item.summary}`);
        break;
      }

      case 'tool.finished': {
        const item = this.find(`tool-${event.toolUseId}`);
        if (item?.kind !== 'tool') break;
        this.upsert({
          ...item,
          status: event.ok ? 'ok' : 'error',
          output: event.output === undefined ? undefined : truncate(event.output, MAX_TOOL_OUTPUT),
        });
        break;
      }

      case 'approval.requested': {
        const rule = this.summary.autoAllow.find((r) => matchesRule(r, event.toolName, event.input));
        if (rule && this.process) {
          this.process.decide(event.requestId, 'allow');
          this.upsert({
            kind: 'approval',
            id: `approval-${event.requestId}`,
            at: now(),
            toolName: event.toolName,
            summary: summarizeTool(event.toolName, event.input),
            input: event.input,
            status: 'allowed',
            autoAllowed: true,
            decidedAt: now(),
          });
          break;
        }
        const item: ApprovalItem = {
          kind: 'approval',
          id: `approval-${event.requestId}`,
          at: now(),
          toolName: event.toolName,
          summary: summarizeTool(event.toolName, event.input),
          input: event.input,
          status: 'pending',
        };
        this.approvalRequests.set(item.id, event.requestId);
        this.upsert(item);
        this.setPreview(`Waiting for approval: ${event.toolName}`);
        this.refreshStatus();
        break;
      }

      case 'approval.cancelled': {
        const id = `approval-${event.requestId}`;
        const item = this.find(id);
        this.approvalRequests.delete(id);
        if (item?.kind === 'approval' && item.status === 'pending') {
          this.upsert({ ...item, status: 'cancelled', decidedAt: now() });
        }
        this.refreshStatus();
        break;
      }

      case 'turn.finished':
        this.turnActive = false;
        this.finishStreaming();
        if (!event.ok && event.error) this.notice('error', event.error);
        this.refreshStatus();
        this.resolveTurnWaiters({ ok: event.ok, error: event.error });
        break;

      case 'usage': {
        const usage = this.summary.usage;
        const costUsd = this.summary.backendIsLocal ? 0 : event.costUsd;
        this.summary = {
          ...this.summary,
          usage: {
            inputTokens: usage.inputTokens + event.inputTokens,
            outputTokens: usage.outputTokens + event.outputTokens,
            costUsd: (usage.costUsd ?? 0) + costUsd,
          },
        };
        this.callbacks.onSessionChanged(this.summary);
        this.callbacks.onUsage?.(this.summary, { inputTokens: event.inputTokens, outputTokens: event.outputTokens, costUsd });
        break;
      }

      case 'rateLimit':
        this.callbacks.onRateLimit?.(event.info);
        break;

      case 'notice':
        this.notice(event.level, event.text);
        break;

      case 'exited':
        this.process = undefined;
        this.turnActive = false;
        this.finishStreaming();
        this.cancelPendingApprovals();
        this.resolveTurnWaiters({ ok: false, error: event.error ?? `Agent exited (code ${event.code})` });
        if (!this.stopped && event.code !== 0 && event.code !== null) {
          this.notice('error', event.error ?? `Agent exited with code ${event.code}`);
          this.setStatus('error');
        } else if (!this.stopped && event.error) {
          this.notice('error', event.error);
          this.setStatus('error');
        } else {
          this.refreshStatus();
        }
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private assistantItem(messageId: string): AssistantMessageItem {
    const existing = this.find(`assistant-${messageId}`);
    if (existing?.kind === 'assistant') return existing;
    return { kind: 'assistant', id: `assistant-${messageId}`, at: now(), text: '', streaming: true };
  }

  private finishStreaming(): void {
    for (const item of this.items) {
      if (item.kind === 'assistant' && item.streaming) this.upsert({ ...item, streaming: false });
    }
  }

  private cancelPendingApprovals(): void {
    for (const id of [...this.approvalRequests.keys()]) {
      const item = this.find(id);
      if (item?.kind === 'approval' && item.status === 'pending') {
        this.upsert({ ...item, status: 'cancelled', decidedAt: now() });
      }
    }
    this.approvalRequests.clear();
  }

  private notice(level: 'info' | 'error', text: string): void {
    this.upsert({ kind: 'notice', id: randomUUID(), at: now(), level, text });
  }

  private find(id: string): TranscriptItem | undefined {
    const index = this.itemIndex.get(id);
    return index === undefined ? undefined : this.items[index];
  }

  private upsert(item: TranscriptItem, options: { throttle?: boolean } = {}): void {
    const index = this.itemIndex.get(item.id);
    if (index === undefined) {
      this.itemIndex.set(item.id, this.items.length);
      this.items.push(item);
    } else {
      this.items[index] = item;
    }
    this.touch();

    if (!options.throttle) {
      const timer = this.throttled.get(item.id);
      if (timer) clearTimeout(timer);
      this.throttled.delete(item.id);
      this.callbacks.onItemChanged(this.id, item);
      return;
    }
    // Coalesce rapid streaming updates into at most one publish per interval.
    if (this.throttled.has(item.id)) return;
    this.throttled.set(
      item.id,
      setTimeout(() => {
        this.throttled.delete(item.id);
        const latest = this.find(item.id);
        if (latest) this.callbacks.onItemChanged(this.id, latest);
      }, STREAM_PUBLISH_INTERVAL_MS),
    );
  }

  private refreshStatus(): void {
    const pending = this.approvalRequests.size;
    let status: SessionStatus;
    if (pending > 0) status = 'awaiting_input';
    else if (this.stopped) status = 'stopped';
    else if (this.turnActive) status = 'running';
    else status = 'idle';
    this.summary = { ...this.summary, pendingApprovals: pending };
    this.setStatus(status);
  }

  private setStatus(status: SessionStatus): void {
    this.summary = { ...this.summary, status };
    this.touch();
    this.callbacks.onSessionChanged(this.summary);
  }

  private setPreview(text: string): void {
    this.summary = { ...this.summary, preview: truncate(text.replace(/\s+/g, ' ').trim(), 120) };
    this.callbacks.onSessionChanged(this.summary);
  }

  private touch(): void {
    this.summary = { ...this.summary, updatedAt: now() };
  }
}

function describeChange(tool: string, input: Record<string, unknown>): string {
  const clip = (value: unknown, max: number) => truncate(typeof value === 'string' ? value : '', max);
  if (tool === 'Write') return `new content:\n${clip(input.content, 1200)}`;
  if (tool === 'Edit') return `- ${clip(input.old_string, 600)}\n+ ${clip(input.new_string, 600)}`;
  if (tool === 'MultiEdit' && Array.isArray(input.edits)) return `${input.edits.length} edits`;
  return tool;
}

/** Rough plain-text version of markdown for one-line previews. */
function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>~]/g, '');
}

function now(): string {
  return new Date().toISOString();
}
