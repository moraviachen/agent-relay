import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StoredSession } from './Session.js';

/**
 * Where sessions are persisted. The default writes one JSON file per session;
 * swap in SQLite or anything else by implementing this interface.
 */
export interface SessionStore {
  loadAll(): StoredSession[];
  save(session: StoredSession): void;
  remove(id: string): void;
}

export class JsonFileSessionStore implements SessionStore {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  loadAll(): StoredSession[] {
    const sessions: StoredSession[] = [];
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        sessions.push(JSON.parse(readFileSync(join(this.dir, file), 'utf8')) as StoredSession);
      } catch {
        // Skip unreadable files rather than failing startup.
      }
    }
    return sessions;
  }

  save(session: StoredSession): void {
    writeFileSync(this.path(session.summary.id), JSON.stringify(session), { mode: 0o600 });
  }

  remove(id: string): void {
    rmSync(this.path(id), { force: true });
  }

  private path(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error('Invalid session id');
    return join(this.dir, `${id}.json`);
  }
}

/** Store that keeps nothing; handy for tests. */
export class MemorySessionStore implements SessionStore {
  readonly saved = new Map<string, StoredSession>();
  loadAll() {
    return [...this.saved.values()];
  }
  save(session: StoredSession) {
    this.saved.set(session.summary.id, structuredClone(session));
  }
  remove(id: string) {
    this.saved.delete(id);
  }
}
