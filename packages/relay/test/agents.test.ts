import { generateKeyPairSync } from 'node:crypto';
import type { Capabilities } from '@relay/protocol/v2';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRelay } from '../src/app.js';
import { openDatabase } from '../src/db/database.js';
import { migrate } from '../src/db/migrate.js';

const auth = { authorization: 'Bearer dev' };

const caps = (local: { available: boolean; disabled?: boolean } = { available: true }): Capabilities => ({
  os: 'macOS',
  arch: 'arm64',
  agents: [
    { id: 'claude-code', label: 'Claude', local: false, available: true, models: ['opus', 'sonnet', 'haiku'], disabled: false },
    { id: 'local', label: 'Local', local: true, available: local.available, models: ['gpt-oss:20b-64k'], defaultModel: 'gpt-oss:20b-64k', disabled: local.disabled ?? false },
  ],
});

let app: FastifyInstance;
let relay: ReturnType<typeof createRelay>;

function machine(name = 'Mac'): string {
  const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const { requestId } = relay.devices.startConnect({ name, publicKey });
  return relay.devices.approveConnect(requestId, 'me').deviceId!;
}

async function device(id: string) {
  const list = (await app.inject({ method: 'GET', url: '/api/devices', headers: auth })).json() as Array<Record<string, any>>;
  return list.find((d) => d.id === id)!;
}

async function newJob(projectId: string, agents?: unknown) {
  return app.inject({ method: 'POST', url: '/api/jobs', headers: auth, payload: { projectId, prompt: 'Add a README', ...(agents ? { agents } : {}) } });
}

beforeEach(() => {
  const db = openDatabase(':memory:');
  migrate(db);
  relay = createRelay({ db, devToken: 'dev' });
  app = relay.app;
});
afterEach(() => app.close());

describe('agents per role', () => {
  it("shows what a machine reported and defaults to Claude planning and reviewing, the local model implementing", async () => {
    const id = machine();
    expect(await device(id)).toMatchObject({ agents: null, settings: { saved: false } });
    relay.devices.setCapabilities(id, caps());
    const mac = await device(id);
    expect(mac).toMatchObject({ os: 'macOS', arch: 'arm64', reportedAt: expect.any(Number) });
    expect(mac.agents.map((a: { id: string }) => a.id)).toEqual(['claude-code', 'local']);
    expect(mac.settings).toEqual({
      roles: { planner: { agent: 'claude-code' }, implementer: { agent: 'local' }, reviewer: { agent: 'claude-code' } },
      localEnabled: true,
      saved: false,
    });
  });

  it('uses Claude to implement when the local model is unavailable, switched off on the machine, or turned off on the phone', async () => {
    const id = machine();
    relay.devices.setCapabilities(id, caps({ available: false }));
    expect((await device(id)).settings.roles.implementer).toEqual({ agent: 'claude-code' });
    relay.devices.setCapabilities(id, caps({ available: true, disabled: true }));
    expect((await device(id)).settings.roles.implementer).toEqual({ agent: 'claude-code' });

    relay.devices.setCapabilities(id, caps());
    const roles = { planner: { agent: 'claude-code' }, implementer: { agent: 'claude-code', model: 'sonnet' }, reviewer: { agent: 'claude-code', model: 'opus' } };
    const saved = await app.inject({ method: 'PUT', url: `/api/devices/${id}/settings`, headers: auth, payload: { roles, localEnabled: false } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ roles, localEnabled: false, saved: true });
  });

  it("refuses settings the machine can't run", async () => {
    const id = machine();
    relay.devices.setCapabilities(id, caps({ available: true, disabled: true }));
    const put = (roles: unknown, localEnabled = true) =>
      app.inject({ method: 'PUT', url: `/api/devices/${id}/settings`, headers: auth, payload: { roles, localEnabled } });
    const claude = { agent: 'claude-code' };
    const unknown = await put({ planner: { agent: 'codex' }, implementer: claude, reviewer: claude });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().message).toMatch(/Planner: this machine has no agent "codex"/);
    const off = await put({ planner: claude, implementer: { agent: 'local' }, reviewer: claude });
    expect(off.json().message).toMatch(/Implementer: .*switched off in the machine's daemon.json/);

    relay.devices.setCapabilities(id, caps());
    const localOff = await put({ planner: claude, implementer: { agent: 'local' }, reviewer: claude }, false);
    expect(localOff.json().message).toMatch(/local model is switched off/);
  });

  it("gives each job the machine's choices, or yours for that job, and each step the agent for its role", async () => {
    const id = machine();
    relay.devices.setCapabilities(id, caps());
    const project = relay.store.createProject({ name: 'demo', path: '~/Projects/demo', deviceId: id });

    const plain = await newJob(project.id);
    expect(plain.json().agents).toEqual({ planner: { agent: 'claude-code' }, implementer: { agent: 'local' }, reviewer: { agent: 'claude-code' } });

    const custom = await newJob(project.id, { planner: { agent: 'claude-code', model: 'opus' } });
    expect(custom.json().agents.planner).toEqual({ agent: 'claude-code', model: 'opus' });
    expect(custom.json().agents.implementer).toEqual({ agent: 'local' });

    const bad = await newJob(project.id, { implementer: { agent: 'codex' } });
    expect(bad.statusCode).toBe(400);

    const step = relay.store.claimStep(id, 60_000)!;
    expect(step).toMatchObject({ kind: 'plan', agent: 'claude-code', model: null });
    const second = relay.store.claimStep(id, 60_000)!;
    expect(second).toMatchObject({ kind: 'plan', agent: 'claude-code', model: 'opus' });
  });

  it("leaves the choice to a machine that hasn't reported its agents (older daemons)", async () => {
    const id = machine();
    const project = relay.store.createProject({ name: 'demo', path: '~/Projects/demo', deviceId: id });
    const job = await newJob(project.id);
    expect(job.json().agents).toBeNull();
    expect(relay.store.claimStep(id, 60_000)).toMatchObject({ agent: null, model: null });
  });

  it("only hands a project's steps to its own machine", async () => {
    const mac = machine('Mac');
    const pc = machine('PC');
    const project = relay.store.createProject({ name: 'demo', path: '~/Projects/demo', deviceId: mac });
    await newJob(project.id);
    expect(relay.store.claimStep(pc, 60_000)).toBeUndefined();
    expect(relay.store.claimStep(mac, 60_000)).toBeDefined();
  });

  it('refuses a project on a revoked machine', async () => {
    const id = machine();
    await app.inject({ method: 'POST', url: `/api/devices/${id}/revoke`, headers: auth });
    const response = await app.inject({ method: 'POST', url: '/api/projects', headers: auth, payload: { name: 'x', path: '~/Projects/x', deviceId: id } });
    expect(response.statusCode).toBe(409);
  });
});

describe('disconnecting and deleting machines', () => {
  it('disconnects a machine and reconnects it later, without pairing again', async () => {
    const id = machine();
    const off = await app.inject({ method: 'POST', url: `/api/devices/${id}/disconnect`, headers: auth });
    expect(off.json()).toMatchObject({ pausedAt: expect.any(Number), online: false, revokedAt: null });
    expect(relay.devices.isPaused(id)).toBe(true);
    const on = await app.inject({ method: 'POST', url: `/api/devices/${id}/reconnect`, headers: auth });
    expect(on.json()).toMatchObject({ pausedAt: null });
    expect(relay.devices.isPaused(id)).toBe(false);
  });

  it('can only delete a revoked machine; its projects stay, no longer tied to it', async () => {
    const id = machine();
    relay.devices.setCapabilities(id, caps());
    await app.inject({ method: 'PUT', url: `/api/devices/${id}/settings`, headers: auth, payload: { roles: (await device(id)).settings.roles, localEnabled: true } });
    const project = relay.store.createProject({ name: 'demo', path: '~/Projects/demo', deviceId: id });

    const early = await app.inject({ method: 'DELETE', url: `/api/devices/${id}`, headers: auth });
    expect(early.statusCode).toBe(409);
    expect(early.json().message).toMatch(/Revoke/);

    await app.inject({ method: 'POST', url: `/api/devices/${id}/revoke`, headers: auth });
    const gone = await app.inject({ method: 'DELETE', url: `/api/devices/${id}`, headers: auth });
    expect(gone.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/devices', headers: auth })).json()).toEqual([]);
    expect(relay.store.listProjects()).toMatchObject([{ id: project.id, deviceId: null }]);
    expect((await app.inject({ method: 'DELETE', url: `/api/devices/${id}`, headers: auth })).statusCode).toBe(404);
  });

  it("can't disconnect or reconnect a revoked machine", async () => {
    const id = machine();
    await app.inject({ method: 'POST', url: `/api/devices/${id}/revoke`, headers: auth });
    expect((await app.inject({ method: 'POST', url: `/api/devices/${id}/disconnect`, headers: auth })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/api/devices/${id}/reconnect`, headers: auth })).statusCode).toBe(409);
  });
});
