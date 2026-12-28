import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRelay } from '../src/app.js';
import { openDatabase } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';

const PUBLIC = 'https://relay.example.com';
const ME = { id: 50001407, login: 'moraviachen' };

let app: FastifyInstance;
let githubUser: { id: number; login: string };

/** Stands in for github.com and api.github.com. */
const fakeGitHub: typeof fetch = async (input) => {
  const url = String(input);
  if (url.startsWith('https://github.com/login/oauth/access_token')) return Response.json({ access_token: 'gho_test' });
  if (url === 'https://api.github.com/user') return Response.json(githubUser);
  return new Response('not found', { status: 404 });
};

beforeEach(() => {
  githubUser = ME;
  const db = openDatabase(':memory:');
  migrate(db);
  app = createRelay({
    db,
    auth: {
      devToken: 'dev',
      publicUrl: PUBLIC,
      github: { clientId: 'cid', clientSecret: 'secret', allowedIds: [ME.id] },
      fetch: fakeGitHub,
    },
  }).app;
});
afterEach(() => app.close());

/** Runs the OAuth dance and returns the session cookie. */
async function signIn(): Promise<string | undefined> {
  const start = await app.inject({ method: 'GET', url: '/auth/github' });
  expect(start.statusCode).toBe(302);
  const location = new URL(start.headers.location as string);
  expect(location.origin + location.pathname).toBe('https://github.com/login/oauth/authorize');
  expect(location.searchParams.get('redirect_uri')).toBe(`${PUBLIC}/auth/github/callback`);
  const state = location.searchParams.get('state')!;
  const stateCookie = String(start.headers['set-cookie']).split(';')[0]!;

  const back = await app.inject({ method: 'GET', url: `/auth/github/callback?code=abc&state=${state}`, headers: { cookie: stateCookie } });
  if (back.statusCode !== 302) return undefined;
  const cookies = ([] as string[]).concat(back.headers['set-cookie'] as string | string[]);
  return cookies.find((c) => c.startsWith('relay_session='))?.split(';')[0];
}

describe('GitHub sign-in', () => {
  it('signs in an allowed account with a secure, httpOnly session cookie', async () => {
    const start = await app.inject({ method: 'GET', url: '/auth/github' });
    const state = new URL(start.headers.location as string).searchParams.get('state')!;
    const back = await app.inject({
      method: 'GET',
      url: `/auth/github/callback?code=abc&state=${state}`,
      headers: { cookie: String(start.headers['set-cookie']).split(';')[0]! },
    });
    expect(back.statusCode).toBe(302);
    const session = ([] as string[]).concat(back.headers['set-cookie'] as string[]).find((c) => c.startsWith('relay_session='))!;
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/Secure/);
    expect(session).toMatch(/SameSite=Lax/);

    const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: session.split(';')[0]! } });
    expect(me.json()).toEqual({ login: 'moraviachen', githubId: ME.id });
  });

  it('refuses a callback whose state does not match', async () => {
    await app.inject({ method: 'GET', url: '/auth/github' });
    const back = await app.inject({ method: 'GET', url: '/auth/github/callback?code=abc&state=forged', headers: { cookie: 'relay_oauth_state=other' } });
    expect(back.statusCode).toBe(400);
  });

  it('refuses GitHub accounts that are not on the list', async () => {
    githubUser = { id: 12345678, login: 'someone-else' };
    expect(await signIn()).toBeUndefined();
  });

  it('only accepts writes from the relay\'s own page when signed in with a cookie', async () => {
    const session = (await signIn())!;
    const body = { name: 'p', path: '/p' };
    const noOrigin = await app.inject({ method: 'POST', url: '/api/projects', headers: { cookie: session }, payload: body });
    expect(noOrigin.statusCode).toBe(403);
    const elsewhere = await app.inject({ method: 'POST', url: '/api/projects', headers: { cookie: session, origin: 'https://evil.example' }, payload: body });
    expect(elsewhere.statusCode).toBe(403);
    const own = await app.inject({ method: 'POST', url: '/api/projects', headers: { cookie: session, origin: PUBLIC }, payload: body });
    expect(own.statusCode).toBe(201);
    // Reads need no Origin.
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: session } })).statusCode).toBe(200);
  });

  it('signs out', async () => {
    const session = (await signIn())!;
    await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie: session } });
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: session } })).statusCode).toBe(401);
  });

  it('still accepts the dev token, and nothing else', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/jobs', headers: { authorization: 'Bearer dev' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/jobs', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/jobs', headers: { cookie: 'relay_session=made-up' } })).statusCode).toBe(401);
  });
});

describe('hardening', () => {
  it('sends security headers', async () => {
    const response = await app.inject({ method: 'GET', url: '/healthz' });
    expect(response.headers['content-security-policy']).toContain("default-src 'self'");
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(response.headers['strict-transport-security']).toBeDefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('slows down pairing-code guessing', async () => {
    const tries = [];
    for (let i = 0; i < 12; i++) {
      tries.push(
        (await app.inject({ method: 'POST', url: '/api/devices/pair', payload: { code: 'AAAA-BBBB', name: 'x', publicKey: 'A'.repeat(60) } })).statusCode,
      );
    }
    expect(tries.slice(0, 10).every((status) => status !== 429)).toBe(true);
    expect(tries.slice(10)).toEqual([429, 429]);
  });
});
