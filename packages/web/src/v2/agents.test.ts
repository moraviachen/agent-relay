import type { DeviceView, ProjectView, RoleChoices } from '@relay/protocol/v2';
import { describe, expect, it } from 'vitest';
import { changedRoles, choosableAgents, describeChoice, machineFor } from './agents';

const device = (over: Partial<DeviceView>): DeviceView => ({
  id: 'D1',
  name: 'Mac',
  createdAt: 0,
  lastSeenAt: null,
  revokedAt: null,
  pausedAt: null,
  online: true,
  os: 'macOS',
  arch: 'arm64',
  reportedAt: 1,
  agents: [
    { id: 'claude-code', label: 'Claude Code', local: false, available: true, models: ['opus'], disabled: false },
    { id: 'local', label: 'Local model', local: true, available: true, models: ['gpt-oss:20b-64k'], disabled: false },
    { id: 'codex', label: 'Codex', local: false, available: true, models: [], disabled: true },
  ],
  settings: { roles: { planner: { agent: 'claude-code' }, implementer: { agent: 'local' }, reviewer: { agent: 'claude-code' } }, localEnabled: true, saved: false },
  ...over,
});

const project = (deviceId: string | null): ProjectView => ({ id: 'P1', name: 'demo', path: '~/Projects/demo', deviceId, createdAt: 0 });

describe('agents in the app', () => {
  it('names a choice with its model, or alone for the default', () => {
    expect(describeChoice({ agent: 'claude-code', model: 'opus' })).toBe('Claude Code · opus');
    expect(describeChoice({ agent: 'local' })).toBe('Local model');
    expect(describeChoice({ agent: 'x-agent', model: null })).toBe('x-agent');
  });

  it("offers only agents that aren't switched off, and the local one only when allowed", () => {
    expect(choosableAgents(device({}), true).map((a) => a.id)).toEqual(['claude-code', 'local']);
    expect(choosableAgents(device({}), false).map((a) => a.id)).toEqual(['claude-code']);
  });

  it("finds a project's machine: its own, or the only one", () => {
    const mac = device({ id: 'MAC' });
    const pc = device({ id: 'PC' });
    expect(machineFor(project('PC'), [mac, pc])?.id).toBe('PC');
    expect(machineFor(project(null), [mac])?.id).toBe('MAC');
    expect(machineFor(project(null), [mac, pc])).toBeUndefined();
    expect(machineFor(project(null), [mac, device({ id: 'OLD', revokedAt: 5 })])?.id).toBe('MAC');
  });

  it('sends only the roles changed for this job', () => {
    const base: RoleChoices = { planner: { agent: 'claude-code' }, implementer: { agent: 'local' }, reviewer: { agent: 'claude-code' } };
    expect(changedRoles(base, base)).toEqual({});
    expect(changedRoles(base, { ...base, implementer: { agent: 'claude-code', model: 'opus' } })).toEqual({
      implementer: { agent: 'claude-code', model: 'opus' },
    });
  });
});
