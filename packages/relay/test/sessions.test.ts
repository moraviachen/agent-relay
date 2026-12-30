import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRelay } from '../src/app.js';
import { openDatabase } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';
import { describeBrowser } from '../src/store/AuthStore.js';

const PUBLIC = 'https://relay.example.com';
const ME = { id: 50001407, login: 'moraviachen' };
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

let app: FastifyInstance;
let relay: ReturnType<typeof createRelay>;

const fakeGitHub: typeof fetch = async (input) => {
  const url = String(input);
  if (url.startsWith('https://github.com/login/oauth/access_token')) return Response.json({ access_token: 'gho_test' });
  if (url === 'https://api.github.com/user') return Response.json(ME);
  return new Response('not found', { status: 404 });
};

beforeEach(() => {
  const db = openDatabase(':memory:');
  migrate(db);
  relay = createRelay({
    db,
    devToken: 'dev',
    auth: { publicUrl: PUBLIC, github: { clientId: 'cid', clientSecret: 'secret', allowedIds: [ME.id] }, fetch: fakeGitHub },
  });
  app = relay.app;
});
afterEach(() => app.close());

/** Signs in from a browser; returns headers that act as that browser. */
async function signIn(userAgent: string) {
  const start = await app.inject({ method: 'GET', url: '/auth/github', headers: { 'user-agent': userAgent } });
  const state = new URL(start.headers.location as string).searchParams.get('state')!;
  const back = await app.inject({
    method: 'GET',
    url: `/auth/github/callback?code=abc&state=${state}`,
    headers: { cookie: String(start.headers['set-cookie']).split(';')[0]!, 'user-agent': userAgent },
  });
  const cookies = ([] as string[]).concat(back.headers['set-cookie'] as string | string[]);
  const session = cookies.find((c) => c.startsWith('relay_session='))!.split(';')[0]!;
  return { cookie: session, origin: PUBLIC, 'user-agent': userAgent };
}

const get = (url: string, headers: Record<string, string>) => app.inject({ method: 'GET', url, headers });

describe('your sign-ins', () => {
  it('lists them, marking this one, with a readable browser name', async () => {
    const phone = await signIn(IPHONE);
    await signIn(WINDOWS);
    const list = (await get('/api/sessions', phone)).json() as Array<{ id: string; browser: string; current: boolean }>;
    expect(list.map((s) => s.browser).sort()).toEqual(['Chrome on Windows', 'Safari on iPhone']);
    expect(list.find((s) => s.current)?.browser).toBe('Safari on iPhone');
    // The list never carries what's in the cookie.
    expect(JSON.stringify(list)).not.toContain(phone.cookie.split('=')[1]);
  });

  it('ends another sign-in, which then no longer works', async () => {
    const phone = await signIn(IPHONE);
    const pc = await signIn(WINDOWS);
    const other = ((await get('/api/sessions', phone)).json() as Array<{ id: string; current: boolean }>).find((s) => !s.current)!;
    const ended = await app.inject({ method: 'DELETE', url: `/api/sessions/${other.id}`, headers: phone });
    expect(ended.statusCode).toBe(204);
    expect((await get('/api/me', pc)).statusCode).toBe(401);
    expect((await get('/api/me', phone)).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${other.id}`, headers: phone })).statusCode).toBe(404);
  });

  it('signs out everywhere else, keeping this one', async () => {
    const phone = await signIn(IPHONE);
    const pc = await signIn(WINDOWS);
    const pc2 = await signIn(WINDOWS);
    const response = await app.inject({ method: 'POST', url: '/api/sessions/sign-out-everywhere', headers: phone, payload: { keepThis: true } });
    expect(response.json()).toEqual({ ended: 2 });
    expect((await get('/api/me', pc)).statusCode).toBe(401);
    expect((await get('/api/me', pc2)).statusCode).toBe(401);
    expect((await get('/api/me', phone)).statusCode).toBe(200);
  });

  it('signs out everywhere, this one included, and clears its cookie', async () => {
    const phone = await signIn(IPHONE);
    const response = await app.inject({ method: 'POST', url: '/api/sessions/sign-out-everywhere', headers: phone, payload: {} });
    expect(response.json()).toEqual({ ended: 1 });
    expect(String(response.headers['set-cookie'])).toMatch(/relay_session=;.*Max-Age=0/);
    expect((await get('/api/me', phone)).statusCode).toBe(401);
  });

  it('only accepts these from the relay’s own page', async () => {
    const phone = await signIn(IPHONE);
    const forged = await app.inject({
      method: 'POST',
      url: '/api/sessions/sign-out-everywhere',
      headers: { ...phone, origin: 'https://evil.example.com' },
      payload: {},
    });
    expect(forged.statusCode).toBe(403);
  });
});

describe('"was this you?" notices', () => {
  it('tells one browser about sign-ins and jobs from another, not about its own', async () => {
    const phone = await signIn(IPHONE);
    const pc = await signIn(WINDOWS);
    const project = relay.store.createProject({ name: 'demo', path: '~/Projects/demo' });
    const job = await app.inject({ method: 'POST', url: '/api/jobs', headers: pc, payload: { projectId: project.id, prompt: 'Add a README' } });
    expect(job.statusCode).toBe(201);

    const onPhone = (await get('/api/security/notices', phone)).json();
    expect(onPhone.signIns).toMatchObject([{ browser: 'Chrome on Windows' }]);
    expect(onPhone.jobs).toMatchObject([{ jobId: job.json().id, prompt: 'Add a README', browser: 'Chrome on Windows' }]);

    const onPc = (await get('/api/security/notices', pc)).json();
    expect(onPc.signIns).toMatchObject([{ browser: 'Safari on iPhone' }]);
    expect(onPc.jobs).toEqual([]);
  });

  it("still flags a job after the browser that started it was signed out", async () => {
    const phone = await signIn(IPHONE);
    const pc = await signIn(WINDOWS);
    const project = relay.store.createProject({ name: 'demo', path: '~/Projects/demo' });
    await app.inject({ method: 'POST', url: '/api/jobs', headers: pc, payload: { projectId: project.id, prompt: 'Add a README' } });
    await app.inject({ method: 'POST', url: '/api/sessions/sign-out-everywhere', headers: phone, payload: { keepThis: true } });
    const notices = (await get('/api/security/notices', phone)).json();
    expect(notices.jobs).toMatchObject([{ browser: 'a browser that has since signed out' }]);
  });
});

describe('browser names', () => {
  it('recognises the common ones', () => {
    expect(describeBrowser(IPHONE)).toBe('Safari on iPhone');
    expect(describeBrowser(WINDOWS)).toBe('Chrome on Windows');
    expect(describeBrowser('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Gecko/20100101 Firefox/133.0')).toBe('Firefox on Mac');
    expect(describeBrowser('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131 Safari/537.36 Edg/131')).toBe('Edge on Windows');
    expect(describeBrowser(undefined)).toBe('Unknown browser');
  });
});
