import type { AgentProfile } from '@relay/agents';
import { CLOSE, type Capabilities } from '@relay/protocol/v2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { profileFor } from '../src/agents.js';
import { forRole } from '../src/config.js';
import { Daemon } from '../src/Daemon.js';
import { ControlledRunner, newJob, pair, rawDaemon, startRelay, waitFor, type TestRelay } from './helpers.js';

const claude: AgentProfile = { id: 'claude-code', label: 'Claude', command: 'claude', permissionMode: 'default' };
const local: AgentProfile = { id: 'local', label: 'Local', command: 'claude', model: 'gpt-oss:20b-64k', permissionMode: 'acceptEdits', ollamaUrl: 'http://localhost:11434' };
const settings = {
  planner: forRole('planner', claude),
  worker: forRole('implementer', local),
  reviewer: forRole('reviewer', claude),
  profiles: [claude, local],
  disabled: new Set<string>(),
};

describe('which profile runs a step', () => {
  it("uses the machine's default for the role when the relay names no agent", () => {
    expect(profileFor(settings, 'implementer').id).toBe('local');
    expect(profileFor(settings, 'planner').id).toBe('claude-code');
  });

  it("applies the role's rules to whichever agent the relay names", () => {
    const implementer = profileFor(settings, 'implementer', { agent: 'claude-code', model: 'sonnet' });
    expect(implementer).toMatchObject({ id: 'claude-code', model: 'sonnet' });
    expect(implementer.disallowedTools).toContain('Bash');
    const reviewer = profileFor(settings, 'reviewer', { agent: 'local' });
    expect(reviewer.disallowedTools).toEqual(expect.arrayContaining(['Edit', 'Write']));
    expect(reviewer.permissionMode).toBe('default');
  });

  it('refuses an agent the machine lacks or switched off', () => {
    expect(() => profileFor(settings, 'planner', { agent: 'codex' })).toThrow(/no agent "codex"/);
    expect(() => profileFor({ ...settings, disabled: new Set(['local']) }, 'implementer', { agent: 'local' })).toThrow(/switched off/);
  });
});

describe('a machine and the relay', () => {
  let relay: TestRelay;
  beforeEach(async () => {
    relay = await startRelay();
  });
  afterEach(() => relay.close());

  const capabilities: Capabilities = {
    os: 'macOS',
    arch: 'arm64',
    agents: [
      { id: 'claude-code', label: 'Claude', local: false, available: true, models: ['opus'], disabled: false },
      { id: 'local', label: 'Local', local: true, available: true, models: ['gpt-oss:20b-64k'], disabled: false },
    ],
  };

  it("reports its agents on connect, and gets each step with the agent for its role", async () => {
    const config = await pair(relay);
    const runner = new ControlledRunner(() => true);
    const daemon = new Daemon({ ...config, runner, minBackoffMs: 30, maxBackoffMs: 200, log: () => {}, capabilities: async () => capabilities });
    daemon.start();
    try {
      await waitFor(() => relay.devices.list(relay.hub.isOnline)[0]?.agents, 'the agents to be reported');
      const job = newJob(relay);
      expect(job.agents).toEqual({ planner: { agent: 'claude-code' }, implementer: { agent: 'local' }, reviewer: { agent: 'claude-code' } });
      const plan = await waitFor(() => runner.calls[0], 'the plan step');
      expect(plan.agent).toEqual({ agent: 'claude-code' });
    } finally {
      daemon.stop();
    }
  });

  it('waits while disconnected from the app, and comes back when reconnected', async () => {
    const config = await pair(relay);
    const logs: string[] = [];
    const daemon = new Daemon({ ...config, runner: new ControlledRunner(), minBackoffMs: 30, maxBackoffMs: 200, pausedRetryMs: 50, log: (m) => logs.push(m) });
    daemon.start();
    try {
      await waitFor(() => relay.hub.isOnline(config.deviceId), 'the first connection');
      relay.devices.pause(config.deviceId, relay.hub.isOnline);
      relay.hub.disconnect(config.deviceId, 'disconnected from the app', CLOSE.paused);
      await waitFor(() => logs.some((m) => m.includes('waiting to be reconnected')), 'the daemon to notice');
      // It keeps checking back but is turned away while paused, and never gives up.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(relay.hub.isOnline(config.deviceId)).toBe(false);
      relay.devices.resume(config.deviceId, relay.hub.isOnline);
      await waitFor(() => relay.hub.isOnline(config.deviceId), 'the daemon to reconnect');
      expect(logs.filter((m) => m.includes('waiting to be reconnected'))).toHaveLength(1);
    } finally {
      daemon.stop();
    }
  });

  it('still accepts a protocol 1 daemon', async () => {
    const config = await pair(relay);
    const raw = await rawDaemon(relay, config, { protocol: 1 });
    await raw.next('welcome');
    raw.close();
  });

  it('turns away a daemon newer than the relay, saying which side to update', async () => {
    const config = await pair(relay);
    const raw = await rawDaemon(relay, config, { protocol: 99 });
    const closed = await raw.closed;
    expect(closed.code).toBe(CLOSE.versionMismatch);
    expect(closed.reason).toMatch(/update the relay/);
  });
});
