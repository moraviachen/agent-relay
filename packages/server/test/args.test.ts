import { describe, expect, it } from 'vitest';
import { buildArgs } from '../src/backends/claude/ClaudeCodeBackend.js';
import { defaultAgents, type AgentProfile } from '../src/config.js';

describe('buildArgs', () => {
  const [claude, local] = defaultAgents() as [AgentProfile, AgentProfile];

  it('runs the local profile on its model with no shell access', () => {
    const args = buildArgs(local, { workdir: '/tmp' });
    expect(args).toContain('gpt-oss:20b');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Bash,WebFetch,WebSearch');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    expect(local.env?.ANTHROPIC_BASE_URL).toBe('http://localhost:11434');
  });

  it('gives a delegating Claude session the relay MCP server, pre-approved', () => {
    const args = buildArgs(claude, { workdir: '/tmp', delegation: { mcpUrl: 'http://127.0.0.1:8765/mcp/s1', secret: 'x', workerLabel: 'Local' } });
    const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]!);
    expect(config.mcpServers.relay).toEqual({ type: 'http', url: 'http://127.0.0.1:8765/mcp/s1', headers: { Authorization: 'Bearer x' } });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(
      'mcp__relay__delegate_to_local,mcp__relay__check_worker,mcp__relay__cancel_worker',
    );
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('delegate_to_local');
    expect(args).not.toContain('--model');
  });
});
