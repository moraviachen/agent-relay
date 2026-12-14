import { describe, expect, it } from 'vitest';
import { buildArgs } from '../src/claude/ClaudeCodeBackend.js';
import { defaultAgents, type AgentProfile } from '../src/profile.js';

describe('buildArgs', () => {
  const [claude, local] = defaultAgents() as [AgentProfile, AgentProfile];

  it('runs the local profile on its model with no shell access', () => {
    const args = buildArgs(local, { workdir: '/tmp' });
    expect(args).toContain('gpt-oss:20b');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Bash,WebFetch,WebSearch');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    expect(local.env?.ANTHROPIC_BASE_URL).toBe('http://localhost:11434');
  });

  it('gives a session an MCP server, its tools pre-approved, and extra instructions', () => {
    const args = buildArgs(claude, {
      workdir: '/tmp',
      delegation: {
        mcpUrl: 'http://127.0.0.1:8765/mcp/s1',
        secret: 'x',
        serverName: 'tools',
        allowedTools: ['mcp__tools__a', 'mcp__tools__b'],
        systemPrompt: 'Use the tools.',
      },
    });
    const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]!);
    expect(config.mcpServers.tools).toEqual({ type: 'http', url: 'http://127.0.0.1:8765/mcp/s1', headers: { Authorization: 'Bearer x' } });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__tools__a,mcp__tools__b');
    expect(args[args.indexOf('--append-system-prompt') + 1]).toBe('Use the tools.');
    expect(args).not.toContain('--model');
  });
});
