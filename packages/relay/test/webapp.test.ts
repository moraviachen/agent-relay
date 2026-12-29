import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRelay } from '../src/app.js';
import { openDatabase } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';

let dist: string;
let app: FastifyInstance;

beforeAll(() => {
  dist = mkdtempSync(join(tmpdir(), 'relay-web-'));
  mkdirSync(join(dist, 'assets'));
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Agent Relay</title><div id="root"></div>');
  writeFileSync(join(dist, 'assets', 'index-abc123.js'), 'console.log(1)');
  writeFileSync(join(dist, 'manifest.webmanifest'), '{}');
});
afterAll(() => rmSync(dist, { recursive: true, force: true }));
afterEach(() => app.close());

function relay(options: { webDist?: string; github?: boolean } = {}) {
  const db = openDatabase(':memory:');
  migrate(db);
  app = createRelay({
    db,
    webDist: options.webDist,
    auth: {
      devToken: 'dev',
      github: options.github ? { clientId: 'cid', clientSecret: 'secret', allowedIds: [1] } : undefined,
    },
  }).app;
  return app;
}

describe('serving the phone app', () => {
  it('serves index.html at / and for app pages, never cached', async () => {
    relay({ webDist: dist });
    for (const url of ['/', '/?job=01ABC', '/devices']) {
      const page = await app.inject({ method: 'GET', url });
      expect(page.statusCode, url).toBe(200);
      expect(page.headers['content-type']).toMatch(/text\/html/);
      expect(page.body).toContain('id="root"');
      expect(page.headers['cache-control']).toBe('no-cache');
      expect(page.headers['content-security-policy']).toContain("default-src 'self'");
    }
  });

  it('caches hashed bundles for good', async () => {
    relay({ webDist: dist });
    const bundle = await app.inject({ method: 'GET', url: '/assets/index-abc123.js' });
    expect(bundle.statusCode).toBe(200);
    expect(bundle.headers['cache-control']).toContain('immutable');
    expect((await app.inject({ method: 'GET', url: '/manifest.webmanifest' })).statusCode).toBe(200);
  });

  it('keeps the API in charge of its own paths', async () => {
    relay({ webDist: dist });
    const unknownApi = await app.inject({ method: 'GET', url: '/api/nope', headers: { authorization: 'Bearer dev' } });
    expect(unknownApi.statusCode).toBe(404);
    expect(unknownApi.json()).toMatchObject({ error: 'not_found' });
    expect((await app.inject({ method: 'GET', url: '/api/jobs' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/healthz' })).json()).toMatchObject({ ok: true, daemonProtocol: 2 });
    expect((await app.inject({ method: 'GET', url: '/assets/missing.js' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/somewhere' })).statusCode).toBe(404);
  });

  it('answers only the API when the app is not built', async () => {
    relay();
    const page = await app.inject({ method: 'GET', url: '/' });
    expect(page.statusCode).toBe(404);
  });
});

describe('GET /auth/config', () => {
  it('says which sign-in methods exist, without revealing the token', async () => {
    relay({ github: true });
    const config = await app.inject({ method: 'GET', url: '/auth/config' });
    expect(config.statusCode).toBe(200);
    expect(config.json()).toEqual({ github: true, devToken: true });
    expect(config.body).not.toContain('dev"');
  });

  it('reports GitHub off when it is not configured', async () => {
    relay();
    expect((await app.inject({ method: 'GET', url: '/auth/config' })).json()).toEqual({ github: false, devToken: true });
  });
});
