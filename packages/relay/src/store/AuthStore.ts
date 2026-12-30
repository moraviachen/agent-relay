/**
 * Accounts and browser sessions. Only GitHub accounts on the allow-list ever
 * get a row here. A session cookie holds a random token; the database keeps
 * only its SHA-256, so a copy of the database can't be used to sign in. Each
 * session also has a public id, so you can see your sign-ins and end them.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/database.js';
import { ulid } from '../ulid.js';

export interface SessionUser {
  userId: string;
  githubId: number;
  login: string;
  /** Public id of the session this request came with. */
  sessionId: string;
}

export interface SessionView {
  id: string;
  /** e.g. "Safari on iPhone". */
  browser: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

export interface SecurityNotices {
  signIns: Array<{ sessionId: string; browser: string; at: number }>;
  jobs: Array<{ jobId: string; prompt: string; sessionId: string; browser: string; at: number }>;
}

/** Only written when it's at least this old, so every request isn't a write. */
const TOUCH_EVERY_MS = 60_000;

export class AuthStore {
  constructor(
    private readonly db: Db,
    private readonly options: { now?: () => number } = {},
  ) {}

  /** Creates or updates the user for a GitHub account and starts a session. Returns the cookie value. */
  signIn(githubId: number, login: string, ttlMs: number, userAgent?: string): string {
    const now = this.now();
    const existing = this.db.prepare('SELECT id FROM users WHERE github_id = ?').get(githubId) as { id: string } | undefined;
    const userId = existing?.id ?? ulid(now);
    if (existing) this.db.prepare('UPDATE users SET login = ? WHERE id = ?').run(login, userId);
    else this.db.prepare('INSERT INTO users (id, github_id, login, created_at) VALUES (?, ?, ?, ?)').run(userId, githubId, login, now);
    const token = randomBytes(32).toString('base64url');
    this.db
      .prepare(
        'INSERT INTO web_sessions (id, public_id, user_id, user_agent, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(hash(token), ulid(now), userId, userAgent?.slice(0, 300) ?? null, now, now, now + ttlMs);
    this.db.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(now);
    return token;
  }

  /** The signed-in user for a session cookie, if it's valid. */
  session(token: string | undefined, allowedIds: number[]): SessionUser | undefined {
    if (!token) return undefined;
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT u.id AS userId, u.github_id AS githubId, u.login, s.public_id AS sessionId, s.last_seen_at AS lastSeenAt
           FROM web_sessions s JOIN users u ON u.id = s.user_id
          WHERE s.id = ? AND s.expires_at > ?`,
      )
      .get(hash(token), now) as (SessionUser & { lastSeenAt: number | null }) | undefined;
    // Taking someone off the allow-list signs them out everywhere.
    if (!row || !allowedIds.includes(row.githubId)) return undefined;
    if ((row.lastSeenAt ?? 0) < now - TOUCH_EVERY_MS) {
      this.db.prepare('UPDATE web_sessions SET last_seen_at = ? WHERE id = ?').run(now, hash(token));
    }
    return { userId: row.userId, githubId: row.githubId, login: row.login, sessionId: row.sessionId };
  }

  signOut(token: string | undefined): void {
    if (token) this.db.prepare('DELETE FROM web_sessions WHERE id = ?').run(hash(token));
  }

  /** Your sign-ins, most recently used first. `userId` null (the dev token) lists everyone's. */
  listSessions(userId: string | null): SessionView[] {
    const rows = this.db
      .prepare(
        `SELECT public_id, user_agent, created_at, last_seen_at, expires_at FROM web_sessions
          WHERE expires_at > ? AND (? IS NULL OR user_id = ?) ORDER BY last_seen_at DESC`,
      )
      .all(this.now(), userId, userId) as Array<{
      public_id: string;
      user_agent: string | null;
      created_at: number;
      last_seen_at: number | null;
      expires_at: number;
    }>;
    return rows.map((row) => ({
      id: row.public_id,
      browser: describeBrowser(row.user_agent),
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at ?? row.created_at,
      expiresAt: row.expires_at,
    }));
  }

  /** Ends one sign-in. False if there was no such session of yours. */
  endSession(userId: string | null, sessionId: string): boolean {
    const result = this.db
      .prepare('DELETE FROM web_sessions WHERE public_id = ? AND (? IS NULL OR user_id = ?)')
      .run(sessionId, userId, userId);
    return Number(result.changes) > 0;
  }

  /** Ends every sign-in (but `keep`, if given). Returns how many ended. */
  endAllSessions(userId: string | null, keep?: string): number {
    const result = this.db
      .prepare('DELETE FROM web_sessions WHERE (? IS NULL OR user_id = ?) AND (? IS NULL OR public_id <> ?)')
      .run(userId, userId, keep ?? null, keep ?? null);
    return Number(result.changes);
  }

  /**
   * What other sign-ins did lately, for "was this you?" notices: browsers that
   * signed in, and jobs started from a browser other than this one.
   */
  notices(userId: string | null, current: string, sinceMs: number): SecurityNotices {
    const since = this.now() - sinceMs;
    const signIns = this.db
      .prepare(
        `SELECT public_id, user_agent, created_at FROM web_sessions
          WHERE created_at > ? AND public_id <> ? AND (? IS NULL OR user_id = ?) ORDER BY created_at DESC LIMIT 20`,
      )
      .all(since, current, userId, userId) as Array<{ public_id: string; user_agent: string | null; created_at: number }>;
    const jobs = this.db
      .prepare(
        `SELECT j.id, j.prompt, j.created_at, j.created_session, s.user_agent FROM jobs j
           LEFT JOIN web_sessions s ON s.public_id = j.created_session
          WHERE j.created_at > ? AND j.created_session IS NOT NULL AND j.created_session <> ?
          ORDER BY j.created_at DESC LIMIT 20`,
      )
      .all(since, current) as Array<{ id: string; prompt: string; created_at: number; created_session: string; user_agent: string | null }>;
    return {
      signIns: signIns.map((s) => ({ sessionId: s.public_id, browser: describeBrowser(s.user_agent), at: s.created_at })),
      jobs: jobs.map((j) => ({
        jobId: j.id,
        prompt: j.prompt.slice(0, 140),
        sessionId: j.created_session,
        // A session that has since been ended has no row left.
        browser: j.user_agent === null && !this.browserOf(j.created_session) ? 'a browser that has since signed out' : describeBrowser(j.user_agent),
        at: j.created_at,
      })),
    };
  }

  /** A session's browser description, for notices about what it did. */
  browserOf(sessionId: string): string | undefined {
    const row = this.db.prepare('SELECT user_agent FROM web_sessions WHERE public_id = ?').get(sessionId) as { user_agent: string | null } | undefined;
    return row ? describeBrowser(row.user_agent) : undefined;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

function hash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** "Safari on iPhone", "Chrome on Windows": enough to recognise a sign-in, nothing more. */
export function describeBrowser(userAgent: string | null | undefined): string {
  if (!userAgent) return 'Unknown browser';
  const ua = userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\/|FxiOS\//.test(ua)
      ? 'Firefox'
      : /CriOS\/|Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /curl\//.test(ua)
            ? 'curl'
            : 'Browser';
  const os = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : '';
  return os ? `${browser} on ${os}` : browser;
}
