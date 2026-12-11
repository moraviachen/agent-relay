import { existsSync, mkdtempSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovalItem, SessionDetail } from '@relay/protocol';
import { BackendRegistry } from '../src/backends/registry.js';
import { MockBackend } from '../src/backends/mock/MockBackend.js';
import { EventHub } from '../src/events/EventHub.js';
import { buildApp } from '../src/http/app.js';
import { matchesRule, ruleFor, simpleProgram } from '../src/sessions/autoAllow.js';
import { expandHome, SessionManager } from '../src/sessions/SessionManager.js';
import { MemorySessionStore } from '../src/sessions/SessionStore.js';

describe('auto-allow rules', () => {
  it('only treats simple commands as matching a program rule', () => {
    expect(simpleProgram('npm test -- --run')).toBe('npm');
    expect(simpleProgram('npm test && rm -rf ~')).toBeUndefined();
    expect(simpleProgram('npm test; curl evil.sh')).toBeUndefined();
    expect(simpleProgram('cat x | sh')).toBeUndefined();
    expect(simpleProgram('echo $(whoami)')).toBeUndefined();
    expect(simpleProgram('ls > out.txt')).toBeUndefined();
  });

  it('builds narrow Bash rules and falls back to whole-tool rules', () => {
    const npm = ruleFor('Bash', { command: 'npm run build' }, 'command');
    expect(npm).toMatchObject({ toolName: 'Bash', commandPrefix: 'npm', label: 'Bash: npm …' });
    expect(matchesRule(npm, 'Bash', { command: 'npm test' })).toBe(true);
    expect(matchesRule(npm, 'Bash', { command: 'npm test && rm -rf /' })).toBe(false);
    expect(matchesRule(npm, 'Bash', { command: 'git push' })).toBe(false);
    expect(ruleFor('Bash', { command: 'a && b' }, 'command')).toMatchObject({ label: 'All Bash' });
    expect(ruleFor('Edit', { file_path: 'x' }, 'command')).toMatchObject({ toolName: 'Edit', label: 'All Edit' });
    expect(matchesRule(ruleFor('Bash', {}, 'tool'), 'Bash', { command: 'anything | at all' })).toBe(true);
  });
});

const token = 't';
const auth = { authorization: `Bearer ${token}` };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'relay-'));
  const hub = new EventHub();
  const backends = new BackendRegistry([new MockBackend()]);
  const sessions = new SessionManager(backends, new MemorySessionStore(), hub, { defaultWorkdir: root, allowed: [root] });
  const app = await buildApp({ token, sessions, backends, hub, serverInfo: { defaultWorkdir: root, allowedWorkdirs: [root] } });
  return { app, sessions, root };
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe('always allow, end to end', () => {
  it('remembers "npm" and auto-approves the next npm command, but not other programs', async () => {
    const { app, sessions } = await setup();
    cleanup = async () => {
      await sessions.shutdown();
      await app.close();
    };
    const id = (await app.inject({ method: 'POST', url: '/api/sessions', headers: auth, payload: { backend: 'mock', prompt: 'run tests' } })).json<SessionDetail>().session.id;
    await wait(700);
    const pending = sessions.get(id).getDetail().items.find((i): i is ApprovalItem => i.kind === 'approval')!;
    const res = await app.inject({ method: 'POST', url: `/api/sessions/${id}/approvals/${pending.id}`, headers: auth, payload: { decision: 'allow', remember: 'command' } });
    expect(res.statusCode).toBe(200);
    expect(sessions.get(id).getSummary().autoAllow).toMatchObject([{ toolName: 'Bash', commandPrefix: 'npm' }]);
    await wait(2500);

    await app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, headers: auth, payload: { text: 'run them again' } });
    await wait(800);
    const approvals = sessions.get(id).getDetail().items.filter((i): i is ApprovalItem => i.kind === 'approval');
    expect(approvals).toHaveLength(2);
    expect(approvals[1]).toMatchObject({ status: 'allowed', autoAllowed: true });
    expect(sessions.get(id).getSummary().pendingApprovals).toBe(0);

    // Removing the rule brings the prompt back.
    const ruleId = sessions.get(id).getSummary().autoAllow[0]!.id;
    expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${id}/auto-allow/${ruleId}`, headers: auth })).statusCode).toBe(204);
    await wait(2500);
    await app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, headers: auth, payload: { text: 'run once more' } });
    await wait(800);
    const last = sessions.get(id).getDetail().items.filter((i): i is ApprovalItem => i.kind === 'approval').at(-1)!;
    expect(last.status).toBe('pending');
  }, 15_000);

  it('rejects an unknown remember scope', async () => {
    const { app } = await setup();
    cleanup = () => app.close();
    const res = await app.inject({ method: 'POST', url: '/api/sessions/x/approvals/y', headers: auth, payload: { decision: 'allow', remember: 'forever' } });
    expect(res.statusCode).toBe(400);
  });
});

describe('workdirs', () => {
  it('expands ~ like Terminal does', () => {
    expect(expandHome('~')).toBe(homedir());
    expect(expandHome('~/Projects/cat')).toBe(join(homedir(), 'Projects', 'cat'));
    expect(expandHome('/abs/~/x')).toBe('/abs/~/x');
  });

  it('reports a missing folder with a code, and creates it on request', async () => {
    const { app, root } = await setup();
    cleanup = () => app.close();
    const wanted = join(root, 'outdoor-cat', 'app');
    const missing = await app.inject({ method: 'POST', url: '/api/sessions', headers: auth, payload: { backend: 'mock', workdir: wanted } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'workdir_missing' });
    expect(existsSync(wanted)).toBe(false);

    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: auth, payload: { backend: 'mock', workdir: wanted, createWorkdir: true } });
    expect(created.statusCode).toBe(201);
    expect(existsSync(wanted)).toBe(true);
  });

  it('refuses folders outside the allowed roots, even to create them or via a symlink', async () => {
    const { app, root } = await setup();
    cleanup = () => app.close();
    const outside = mkdtempSync(join(tmpdir(), 'elsewhere-'));
    symlinkSync(outside, join(root, 'sneaky'));
    for (const workdir of [join(outside, 'new'), join(root, 'sneaky', 'new'), join(root, '..', 'escape')]) {
      const res = await app.inject({ method: 'POST', url: '/api/sessions', headers: auth, payload: { backend: 'mock', workdir, createWorkdir: true } });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'workdir_not_allowed' });
    }
    expect(existsSync(join(outside, 'new'))).toBe(false);
  });
});
