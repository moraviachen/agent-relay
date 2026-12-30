/**
 * Who may use /api: a browser signed in with an allowed GitHub account
 * (session cookie), or a script holding the dev token (bearer). Writes made
 * with a cookie must come from the relay's own pages (Origin check), so
 * another site can't make your browser act for you.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthStore, SessionUser } from '../store/AuthStore.js';
import { cookie, readCookie } from './cookies.js';
import { HttpError } from './errors.js';

export const SESSION_COOKIE = 'relay_session';
const STATE_COOKIE = 'relay_oauth_state';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface GitHubAuthOptions {
  clientId: string;
  clientSecret: string;
  /** Numeric GitHub user ids allowed to sign in (find yours: api.github.com/users/<login>). */
  allowedIds: number[];
}

export interface AuthOptions {
  /** Bearer token for scripts and curl. Leave unset to accept only signed-in browsers. */
  devToken?: string;
  github?: GitHubAuthOptions;
  /** Where the relay is reached, e.g. https://agent-relay.fly.dev. Used for the OAuth callback and cookie writes. */
  publicUrl?: string;
  /** Routes under /api that need no sign-in. */
  publicRoutes?: string[];
  sessionTtlMs?: number;
  /** For tests: stands in for GitHub. */
  fetch?: typeof fetch;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser | { userId: 'dev-token'; githubId: 0; login: 'dev-token'; sessionId: 'dev-token' };
  }
}

export function registerAuth(app: FastifyInstance, store: AuthStore, options: AuthOptions): void {
  const devToken = options.devToken ? Buffer.from(`Bearer ${options.devToken}`) : undefined;
  const allowedIds = options.github?.allowedIds ?? [];
  const ttlMs = options.sessionTtlMs ?? 30 * 24 * 3_600_000;
  const secure = options.publicUrl?.startsWith('https://') ?? false;

  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?')[0]!;
    if (!path.startsWith('/api/') || options.publicRoutes?.includes(path)) return;

    const bearer = request.headers.authorization;
    if (bearer && devToken) {
      const given = Buffer.from(bearer);
      if (given.length === devToken.length && timingSafeEqual(given, devToken)) {
        request.user = { userId: 'dev-token', githubId: 0, login: 'dev-token', sessionId: 'dev-token' };
        return;
      }
    }
    const user = store.session(readCookie(request.headers.cookie, SESSION_COOKIE), allowedIds);
    if (!user) throw new HttpError(401, 'unauthorized', 'Sign in first');
    if (!SAFE_METHODS.has(request.method) && !sameOrigin(request, options.publicUrl)) {
      throw new HttpError(403, 'forbidden', 'This request must come from the relay\'s own page');
    }
    request.user = user;
  });

  // Tells the sign-in page which ways to sign in exist (never the token itself).
  app.get('/auth/config', async () => ({ github: Boolean(options.github), devToken: Boolean(options.devToken) }));

  app.get('/api/me', async (request) => ({ login: request.user!.login, githubId: request.user!.githubId }));

  app.post('/auth/logout', async (request, reply) => {
    store.signOut(readCookie(request.headers.cookie, SESSION_COOKIE));
    return reply.header('set-cookie', cookie(SESSION_COOKIE, '', { maxAgeSeconds: 0, secure })).send({ ok: true });
  });

  // --- Your sign-ins ------------------------------------------------------------
  // The dev token isn't a sign-in; with it, these act on every user's sessions.
  const owner = (request: FastifyRequest) => (request.user!.userId === 'dev-token' ? null : request.user!.userId);
  const clearCookie = (reply: FastifyReply) => reply.header('set-cookie', cookie(SESSION_COOKIE, '', { maxAgeSeconds: 0, secure }));

  app.get('/api/sessions', async (request) =>
    store.listSessions(owner(request)).map((session) => ({ ...session, current: session.id === request.user!.sessionId })),
  );

  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    if (!store.endSession(owner(request), request.params.id)) throw new HttpError(404, 'not_found', 'No such sign-in');
    request.log.info('ended a sign-in');
    if (request.params.id === request.user!.sessionId) clearCookie(reply);
    return reply.status(204).send();
  });

  /** Ends every sign-in, this one too unless `keepThis`. */
  app.post<{ Body: { keepThis?: boolean } }>('/api/sessions/sign-out-everywhere', async (request, reply) => {
    const keepThis = request.body?.keepThis === true && request.user!.sessionId !== 'dev-token';
    const ended = store.endAllSessions(owner(request), keepThis ? request.user!.sessionId : undefined);
    request.log.warn(`signed out everywhere (${ended} sign-in(s) ended)`);
    if (!keepThis) clearCookie(reply);
    return { ended };
  });

  app.get('/api/security/notices', async (request) => store.notices(owner(request), request.user!.sessionId, 7 * 24 * 3_600_000));

  const github = options.github;
  if (!github) return;
  const http = options.fetch ?? fetch;
  const callbackUrl = (request: FastifyRequest) => `${options.publicUrl ?? originOf(request)}/auth/github/callback`;

  app.get('/auth/github', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
    const state = randomBytes(24).toString('base64url');
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', github.clientId);
    url.searchParams.set('redirect_uri', callbackUrl(request));
    url.searchParams.set('state', state);
    url.searchParams.set('allow_signup', 'false');
    return reply
      .header('set-cookie', cookie(STATE_COOKIE, state, { maxAgeSeconds: 600, path: '/auth', secure }))
      .redirect(url.toString());
  });

  app.get<{ Querystring: { code?: string; state?: string } }>(
    '/auth/github/callback',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const expected = readCookie(request.headers.cookie, STATE_COOKIE);
      const { code, state } = request.query;
      if (!code || !state || !expected || state.length !== expected.length || !timingSafeEqual(Buffer.from(state), Buffer.from(expected))) {
        return page(reply, 400, 'Sign-in expired or was started elsewhere. Try again.');
      }
      const tokenResponse = await http('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: github.clientId, client_secret: github.clientSecret, code, redirect_uri: callbackUrl(request) }),
      });
      const token = ((await tokenResponse.json().catch(() => ({}))) as { access_token?: string }).access_token;
      if (!token) return page(reply, 502, "GitHub didn't accept the sign-in. Try again.");
      const userResponse = await http('https://api.github.com/user', {
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'agent-relay' },
      });
      const account = (await userResponse.json().catch(() => ({}))) as { id?: number; login?: string };
      if (typeof account.id !== 'number' || !account.login) return page(reply, 502, "Couldn't read your GitHub account.");
      if (!github.allowedIds.includes(account.id)) {
        request.log.warn(`refused sign-in from GitHub account ${account.id}`);
        return page(reply, 403, `The GitHub account ${account.login} isn't allowed on this relay.`);
      }
      const session = store.signIn(account.id, account.login, ttlMs, request.headers['user-agent']);
      request.log.info(`signed in GitHub account ${account.login}`);
      return reply
        .header('set-cookie', [
          cookie(SESSION_COOKIE, session, { maxAgeSeconds: Math.floor(ttlMs / 1000), secure }),
          cookie(STATE_COOKIE, '', { maxAgeSeconds: 0, path: '/auth', secure }),
        ])
        .redirect('/');
    },
  );
}

function originOf(request: FastifyRequest): string {
  return `${request.protocol}://${request.headers.host}`;
}

function sameOrigin(request: FastifyRequest, publicUrl: string | undefined): boolean {
  const origin = request.headers.origin ?? (request.headers.referer ? new URL(request.headers.referer).origin : undefined);
  if (!origin) return false;
  return origin === (publicUrl ? new URL(publicUrl).origin : originOf(request));
}

function page(reply: FastifyReply, status: number, message: string) {
  const html = `<!doctype html><meta name="viewport" content="width=device-width"><title>Agent Relay</title>
<body style="font:16px system-ui;margin:3rem auto;max-width:28rem;padding:0 1rem"><h1>Agent Relay</h1><p>${message.replace(/[<>&]/g, '')}</p><p><a href="/">Back</a></p>`;
  return reply.status(status).type('text/html').send(html);
}
