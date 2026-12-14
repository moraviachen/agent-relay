import { buildArgs } from '@relay/agents';
import { describe, expect, it } from 'vitest';
import { defaultAgents, type AgentProfile } from '../src/config.js';
import { delegationPolicy, DELEGATION_TOOL_NAMES, MCP_SERVER_NAME } from '../src/delegation/policy.js';

describe('delegation args (v1 behaviour)', () => {
  const [claude] = defaultAgents() as [AgentProfile];

  it('gives a delegating Claude session the relay MCP server, pre-approved', () => {
    const args = buildArgs(claude, {
      workdir: '/tmp',
      delegation: {
        mcpUrl: 'http://127.0.0.1:8765/mcp/s1',
        secret: 'x',
        serverName: MCP_SERVER_NAME,
        allowedTools: DELEGATION_TOOL_NAMES,
        systemPrompt: delegationPolicy('Local'),
      },
    });
    const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]!);
    expect(config.mcpServers.relay).toEqual({ type: 'http', url: 'http://127.0.0.1:8765/mcp/s1', headers: { Authorization: 'Bearer x' } });
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(
      'mcp__relay__delegate_to_local,mcp__relay__check_worker,mcp__relay__cancel_worker',
    );
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('delegate_to_local');
  });
});
