import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { SessionSummary } from '@relay/protocol';
import type { BackendRegistry } from '../backends/registry.js';
import type { DelegationAccess, RateLimitInfo } from '../backends/types.js';
import type { EventHub } from '../events/EventHub.js';
import { Session, type SessionCallbacks } from './Session.js';
import type { SessionStore } from './SessionStore.js';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    /** Machine-readable reason for clients, e.g. "workdir_missing". */
    readonly code?: string,
  ) {
    super(message);
  }
}

/** "~/x" and "~" mean the home folder, like in Terminal. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

const SAVE_DEBOUNCE_MS = 500;

/** Optional usage hooks: daily ledger and plan limits. */
export interface UsageHooks {
  onUsage(isLocal: boolean, delta: { inputTokens: number; outputTokens: number; costUsd: number }): void;
  onRateLimit(info: RateLimitInfo): void;
}

/** Optional delegation hooks, attached once the DelegationService exists. */
export interface DelegationHooks {
  accessFor(session: Session): DelegationAccess | undefined;
  onSessionChanged(summary: SessionSummary): void;
  forget(sessionId: string): void;
}

/** Creates, finds and removes sessions; persists them and broadcasts their changes. */
export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly saveTimers = new Map<string, NodeJS.Timeout>();
  private readonly callbacks: SessionCallbacks;
  private delegationHooks: DelegationHooks | undefined;
  private usageHooks: UsageHooks | undefined;

  constructor(
    private readonly backends: BackendRegistry,
    private readonly store: SessionStore,
    private readonly hub: EventHub,
    private readonly workdirs: { defaultWorkdir: string; allowed: string[] },
  ) {
    this.callbacks = {
      onSessionChanged: (session) => {
        this.hub.publish({ type: 'session.upsert', session });
        this.scheduleSave(session.id);
        this.delegationHooks?.onSessionChanged(session);
      },
      delegationAccess: (session) => this.delegationHooks?.accessFor(session),
      onUsage: (summary, delta) => this.usageHooks?.onUsage(summary.backendIsLocal, delta),
      onRateLimit: (info) => this.usageHooks?.onRateLimit(info),
      onItemChanged: (sessionId, item) => {
        this.hub.publish({ type: 'item.upsert', sessionId, item });
        this.scheduleSave(sessionId);
      },
    };

    for (const stored of store.loadAll()) {
      const backend = backends.get(stored.summary.backend);
      if (!backend) continue;
      const session = Session.restore(backend, stored, this.callbacks);
      this.sessions.set(session.id, session);
    }
  }

  list(): SessionSummary[] {
    return [...this.sessions.values()]
      .map((session) => session.getSummary())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  attachUsage(hooks: UsageHooks): void {
    this.usageHooks = hooks;
  }

  attachDelegation(hooks: DelegationHooks): void {
    this.delegationHooks = hooks;
  }

  find(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  get(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new HttpError(404, 'Session not found');
    return session;
  }

  async create(options: {
    backend: string;
    workdir?: string;
    title?: string;
    parentId?: string;
    delegate?: boolean;
    createWorkdir?: boolean;
  }): Promise<Session> {
    const backend = this.backends.get(options.backend);
    if (!backend) throw new HttpError(400, `Unknown backend "${options.backend}"`);
    const availability = await backend.checkAvailability();
    if (!availability.available) throw new HttpError(400, availability.reason ?? 'Backend unavailable');

    let delegateTo: string | undefined;
    if (options.delegate) {
      const worker = this.backends.workerFor(backend.id);
      if (!worker) throw new HttpError(400, `${backend.label} sessions can't delegate`);
      delegateTo = worker.id;
    }

    const workdir = this.resolveWorkdir(options.workdir, options.createWorkdir);
    const session = Session.create(
      backend,
      { workdir, title: options.title, parentId: options.parentId, delegateTo },
      this.callbacks,
    );
    this.sessions.set(session.id, session);
    this.callbacks.onSessionChanged(session.getSummary());
    return session;
  }

  async remove(id: string): Promise<void> {
    const session = this.get(id);
    // Workers belong to their orchestrator: remove them too.
    for (const child of [...this.sessions.values()]) {
      if (child.getSummary().parentId === id) await this.remove(child.id);
    }
    this.delegationHooks?.forget(id);
    await session.stop();
    this.sessions.delete(id);
    clearTimeout(this.saveTimers.get(id));
    this.saveTimers.delete(id);
    this.store.remove(id);
    this.hub.publish({ type: 'session.removed', sessionId: id });
  }

  async shutdown(): Promise<void> {
    for (const [id, timer] of this.saveTimers) {
      clearTimeout(timer);
      this.saveNow(id);
    }
    await Promise.all([...this.sessions.values()].map((session) => session.stop().catch(() => undefined)));
  }

  /**
   * Only allow folders inside the configured roots (symlinks resolved).
   * With `create`, a missing folder is created, if it would be inside a root.
   */
  private resolveWorkdir(requested: string | undefined, create = false): string {
    const wanted = resolve(expandHome(requested?.trim() || this.workdirs.defaultWorkdir));
    const exists = existsSync(wanted);
    // For a folder that doesn't exist yet, check where it *would* be: the real path of
    // its nearest existing parent plus the missing part.
    const target = exists ? safeRealpath(wanted) : realpathOfMissing(wanted);
    const roots = this.workdirs.allowed.map((root) => resolve(expandHome(root)));
    const allowed =
      target !== undefined &&
      roots.some((root) => {
        const realRoot = safeRealpath(root);
        return realRoot && (target === realRoot || target.startsWith(realRoot + sep));
      });
    if (!allowed) {
      throw new HttpError(
        403,
        `${wanted} is outside the folders Relay may use (${roots.join(', ')}). ` +
          'Add it to "allowedWorkdirs" in ~/.agent-relay/config.json and restart Relay.',
        'workdir_not_allowed',
      );
    }
    if (!exists) {
      if (!create) throw new HttpError(404, `Folder not found: ${wanted}`, 'workdir_missing');
      mkdirSync(target!, { recursive: true });
    }
    return target!;
  }

  private scheduleSave(id: string): void {
    if (this.saveTimers.has(id)) return;
    this.saveTimers.set(
      id,
      setTimeout(() => {
        this.saveTimers.delete(id);
        this.saveNow(id);
      }, SAVE_DEBOUNCE_MS),
    );
  }

  private saveNow(id: string): void {
    const session = this.sessions.get(id);
    if (session) this.store.save(session.toStored());
  }
}

function realpathOfMissing(path: string): string | undefined {
  const missing: string[] = [];
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return undefined;
    missing.unshift(basename(current));
    current = parent;
  }
  const base = safeRealpath(current);
  return base ? join(base, ...missing) : undefined;
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}
