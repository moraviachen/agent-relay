import { generateKeyPairSync, sign } from 'node:crypto';
import { CONNECT_SIGNATURE_PREFIX } from '@relay/protocol/v2';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRelay } from '../src/app.js';
import { openDatabase, type Db } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';
import { CONNECT_TTL_MS, DeviceStore, MAX_OPEN_CONNECT_REQUESTS } from '../src/store/DeviceStore.js';

const auth = { authorization: 'Bearer dev' };

function machineKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    sign: (message: string) => sign(null, Buffer.from(message), privateKey).toString('base64'),
  };
}

function pollBody(requestId: string, key: ReturnType<typeof machineKey>, timestamp = Date.now()) {
  return { requestId, timestamp, signature: key.sign(`${CONNECT_SIGNATURE_PREFIX}${requestId}:${timestamp}`) };
}

describe('connecting a machine (HTTP)', () => {
  let app: FastifyInstance;
  let relay: ReturnType<typeof createRelay>;

  beforeEach(() => {
    const db = openDatabase(':memory:');
    migrate(db);
    relay = createRelay({ db, devToken: 'dev', auth: { publicUrl: 'https://relay.example.com' } });
    app = relay.app;
  });
  afterEach(() => app.close());

  async function start(key = machineKey(), name = 'MacBook-Air') {
    const response = await app.inject({ method: 'POST', url: '/api/devices/connect', payload: { name, publicKey: key.publicKey, os: 'macOS', arch: 'arm64' } });
    expect(response.statusCode).toBe(201);
    return { key, started: response.json() as { requestId: string; code: string; verifyUrl: string; pollIntervalMs: number; expiresAt: number } };
  }

  it('connects a machine: start without sign-in, look up by code, allow, collect the device id', async () => {
    const { key, started } = await start();
    expect(started.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(started.verifyUrl).toBe(`https://relay.example.com/?connect=${started.code}`);
    expect(started.pollIntervalMs).toBeGreaterThan(0);

    const waiting = await app.inject({ method: 'POST', url: '/api/devices/connect/poll', payload: pollBody(started.requestId, key) });
    expect(waiting.json()).toEqual({ status: 'pending' });

    const open = await app.inject({ method: 'GET', url: '/api/devices/connect-requests', headers: auth });
    expect(open.json()).toMatchObject([{ id: started.requestId, name: 'MacBook-Air', os: 'macOS', arch: 'arm64', status: 'pending' }]);
    // The list never carries the code: you have to read it off the machine.
    expect(open.body).not.toContain(started.code);

    // Lower case and without the dash works too; so does what the machine printed.
    const typed = started.code.replace('-', '').toLowerCase();
    const found = await app.inject({ method: 'POST', url: '/api/devices/connect/lookup', headers: auth, payload: { code: typed } });
    expect(found.json()).toMatchObject({ id: started.requestId, status: 'pending' });

    const allowed = await app.inject({ method: 'POST', url: `/api/devices/connect/${started.requestId}/approve`, headers: auth, payload: {} });
    expect(allowed.statusCode).toBe(200);
    const deviceId = allowed.json().deviceId as string;
    expect(allowed.json()).toMatchObject({ status: 'approved', deviceId: expect.any(String) });

    const done = await app.inject({ method: 'POST', url: '/api/devices/connect/poll', payload: pollBody(started.requestId, key) });
    expect(done.json()).toEqual({ status: 'approved', deviceId });

    // The new device trusts exactly the key the machine asked with.
    expect(relay.devices.verify(deviceId, 'hello', key.sign('hello'))).toBe('ok');
    expect(relay.devices.verify(deviceId, 'hello', machineKey().sign('hello'))).toBe('bad_signature');
    const list = await app.inject({ method: 'GET', url: '/api/devices', headers: auth });
    expect(list.json()).toMatchObject([{ id: deviceId, name: 'MacBook-Air' }]);
    expect((await app.inject({ method: 'GET', url: '/api/devices/connect-requests', headers: auth })).json()).toEqual([]);
  });

  it('lets you rename the machine when allowing it', async () => {
    const { started } = await start();
    const allowed = await app.inject({ method: 'POST', url: `/api/devices/connect/${started.requestId}/approve`, headers: auth, payload: { name: 'Home Mac' } });
    const list = await app.inject({ method: 'GET', url: '/api/devices', headers: auth });
    expect(list.json()).toMatchObject([{ id: allowed.json().deviceId, name: 'Home Mac' }]);
  });

  it('tells a denied machine so, and creates no device', async () => {
    const { key, started } = await start();
    const denied = await app.inject({ method: 'POST', url: `/api/devices/connect/${started.requestId}/deny`, headers: auth });
    expect(denied.json()).toMatchObject({ status: 'denied', deviceId: null });
    const poll = await app.inject({ method: 'POST', url: '/api/devices/connect/poll', payload: pollBody(started.requestId, key) });
    expect(poll.json()).toEqual({ status: 'denied' });
    expect((await app.inject({ method: 'GET', url: '/api/devices', headers: auth })).json()).toEqual([]);
  });

  it('answers each request once', async () => {
    const { started } = await start();
    await app.inject({ method: 'POST', url: `/api/devices/connect/${started.requestId}/approve`, headers: auth, payload: {} });
    const again = await app.inject({ method: 'POST', url: `/api/devices/connect/${started.requestId}/approve`, headers: auth, payload: {} });
    expect(again.statusCode).toBe(409);
    const deny = await app.inject({ method: 'POST', url: `/api/devices/connect/${started.requestId}/deny`, headers: auth });
    expect(deny.statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: '/api/devices', headers: auth })).json()).toHaveLength(1);
  });

  it('only gives the answer to the machine holding the key', async () => {
    const { started } = await start();
    await app.inject({ method: 'POST', url: `/api/devices/connect/${started.requestId}/approve`, headers: auth, payload: {} });
    const stranger = await app.inject({ method: 'POST', url: '/api/devices/connect/poll', payload: pollBody(started.requestId, machineKey()) });
    expect(stranger.statusCode).toBe(401);
    expect(stranger.body).not.toContain('deviceId');
    // An unknown id gets the same answer as a bad signature.
    const unknown = await app.inject({ method: 'POST', url: '/api/devices/connect/poll', payload: pollBody('01JAAAAAAAAAAAAAAAAAAAAAAA', machineKey()) });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().message).toBe(stranger.json().message);
  });

  it('refuses a replayed poll from long ago', async () => {
    const { key, started } = await start();
    const old = await app.inject({ method: 'POST', url: '/api/devices/connect/poll', payload: pollBody(started.requestId, key, Date.now() - 10 * 60_000) });
    expect(old.statusCode).toBe(401);
    expect(old.json().message).toMatch(/clock/);
  });

  it('needs a sign-in to look up, list, allow or deny', async () => {
    const { started } = await start();
    for (const [method, url] of [
      ['POST', '/api/devices/connect/lookup'],
      ['GET', '/api/devices/connect-requests'],
      ['POST', `/api/devices/connect/${started.requestId}/approve`],
      ['POST', `/api/devices/connect/${started.requestId}/deny`],
    ] as const) {
      const response = await app.inject({ method, url, payload: method === 'POST' ? { code: started.code } : undefined });
      expect(response.statusCode, url).toBe(401);
    }
  });

  it('refuses bad input', async () => {
    const notEd25519 = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const ec = await app.inject({ method: 'POST', url: '/api/devices/connect', payload: { name: 'x', publicKey: notEd25519 } });
    expect(ec.statusCode).toBe(400);
    const missing = await app.inject({ method: 'POST', url: '/api/devices/connect', payload: { publicKey: machineKey().publicKey } });
    expect(missing.statusCode).toBe(400);
    const wrong = await app.inject({ method: 'POST', url: '/api/devices/connect/lookup', headers: auth, payload: { code: 'ZZZZ-ZZZZ' } });
    expect(wrong.statusCode).toBe(404);
  });
});

describe('connect requests over time', () => {
  let db: Db;
  let now: number;
  let store: DeviceStore;

  beforeEach(() => {
    db = openDatabase(':memory:');
    migrate(db);
    now = 1_800_000_000_000;
    store = new DeviceStore(db, { now: () => now });
  });

  it('expires after 10 minutes: no longer listed, can no longer be allowed, the machine is told', () => {
    const key = machineKey();
    const { requestId, code } = store.startConnect({ name: 'Mac', publicKey: key.publicKey });
    now += CONNECT_TTL_MS + 1;
    expect(store.openConnectRequests()).toEqual([]);
    expect(store.lookupConnect(code).status).toBe('expired');
    expect(() => store.approveConnect(requestId, 'me')).toThrow(/expired/);
    expect(store.pollConnect(pollBody(requestId, key, now))).toEqual({ status: 'expired' });
  });

  it('caps how many machines can wait at once', () => {
    for (let i = 0; i < MAX_OPEN_CONNECT_REQUESTS; i++) store.startConnect({ name: `m${i}`, publicKey: machineKey().publicKey });
    expect(() => store.startConnect({ name: 'one more', publicKey: machineKey().publicKey })).toThrow(/Too many/);
    // Expired requests stop counting.
    now += CONNECT_TTL_MS + 1;
    expect(store.startConnect({ name: 'later', publicKey: machineKey().publicKey }).code).toBeTruthy();
  });

  it('keeps only a hash of the code', () => {
    const { code } = store.startConnect({ name: 'Mac', publicKey: machineKey().publicKey });
    const dump = JSON.stringify(db.prepare('SELECT * FROM connect_requests').all());
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(code.replace('-', ''));
  });
});
