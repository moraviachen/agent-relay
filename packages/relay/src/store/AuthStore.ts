/**
 * Accounts and browser sessions. Only GitHub accounts on the allow-list ever
 * get a row here. A session cookie holds a random id; the database keeps only
 * its SHA-256, so a copy of the database can't be used to sign in.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/database.js';
import { ulid } from '../ulid.js';

export interface SessionUser {
  userId: string;
  githubId: number;
  login: string;
}

export class AuthStore {
  constructor(
    private readonly db: Db,
    private readonly options: { now?: () => number } = {},
  ) {}

  /** Creates or updates the user for a GitHub account and starts a session. Returns the cookie value. */
  signIn(githubId: number, login: string, ttlMs: number): string {
    const now = this.now();
    const existing = this.db.prepare('SELECT id FROM users WHERE github_id = ?').get(githubId) as { id: string } | undefined;
    const userId = existing?.id ?? ulid(now);
    if (existing) this.db.prepare('UPDATE users SET login = ? WHERE id = ?').run(login, userId);
    else this.db.prepare('INSERT INTO users (id, github_id, login, created_at) VALUES (?, ?, ?, ?)').run(userId, githubId, login, now);
    const token = randomBytes(32).toString('base64url');
    this.db
      .prepare('INSERT INTO web_sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(hash(token), userId, now, now + ttlMs);
    this.db.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(now);
    return token;
  }

  /** The signed-in user for a session cookie, if it's valid. */
  session(token: string | undefined, allowedIds: number[]): SessionUser | undefined {
    if (!token) return undefined;
    const row = this.db
      .prepare(
        `SELECT u.id AS userId, u.github_id AS githubId, u.login FROM web_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.id = ? AND s.expires_at > ?`,
      )
      .get(hash(token), this.now()) as SessionUser | undefined;
    // Taking someone off the allow-list signs them out everywhere.
    return row && allowedIds.includes(row.githubId) ? row : undefined;
  }

  signOut(token: string | undefined): void {
    if (token) this.db.prepare('DELETE FROM web_sessions WHERE id = ?').run(hash(token));
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
