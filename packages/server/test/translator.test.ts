import { describe, expect, it } from 'vitest';
import { ClaudeStreamTranslator } from '../src/backends/claude/translator.js';
import type { BackendEvent } from '../src/backends/types.js';

function setup() {
  const events: BackendEvent[] = [];
  const responses: Array<{ requestId: string; response: Record<string, unknown> }> = [];
  const translator = new ClaudeStreamTranslator(
    (event) => events.push(event),
    (requestId, response) => responses.push({ requestId, response }),
  );
  return { translator, events, responses };
}

describe('ClaudeStreamTranslator', () => {
  it('maps init, streaming text, tools and result', () => {
    const { translator, events } = setup();
    translator.handle({ type: 'system', subtype: 'init', session_id: 'abc' });
    translator.handle({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
    translator.handle({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } },
    });
    translator.handle({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hello' }] } });
    translator.handle({
      type: 'assistant',
      message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
    });
    translator.handle({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] },
    });
    translator.handle({ type: 'result', subtype: 'success', is_error: false });

    expect(events).toEqual([
      { type: 'ready', resumeId: 'abc' },
      { type: 'text.delta', messageId: 'm1', text: 'Hel' },
      { type: 'text.done', messageId: 'm1', text: 'Hello' },
      { type: 'tool.started', toolUseId: 't1', toolName: 'Bash', input: { command: 'ls' } },
      { type: 'tool.finished', toolUseId: 't1', ok: true, output: 'a.txt' },
      { type: 'turn.finished', ok: true, error: undefined },
    ]);
  });

  it('joins text blocks of one message split across lines', () => {
    const { translator, events } = setup();
    translator.handle({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'One' }] } });
    translator.handle({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'Two' }] } });
    expect(events.at(-1)).toEqual({ type: 'text.done', messageId: 'm', text: 'One\n\nTwo' });
  });

  it('answers can_use_tool with allow (echoing input) or deny', () => {
    const { translator, events, responses } = setup();
    const input = { command: 'rm -rf build' };
    translator.handle({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input } });
    translator.handle({ type: 'control_request', request_id: 'r2', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: {} } });
    expect(events).toContainEqual({ type: 'approval.requested', requestId: 'r1', toolName: 'Bash', input });

    translator.answerApproval('r1', 'allow');
    translator.answerApproval('r2', 'deny', 'not now');
    translator.answerApproval('r1', 'allow'); // duplicate: ignored

    expect(responses).toEqual([
      { requestId: 'r1', response: { behavior: 'allow', updatedInput: input } },
      { requestId: 'r2', response: { behavior: 'deny', message: 'not now' } },
    ]);
  });

  it('refuses unsupported control requests', () => {
    const { translator, responses } = setup();
    translator.handle({ type: 'control_request', request_id: 'h', request: { subtype: 'hook_callback' } });
    expect(responses[0]?.response.behavior).toBe('deny');
  });
});

describe('usage tracking', () => {
  const usageEvents = (events: BackendEvent[]) =>
    events.filter((e): e is Extract<BackendEvent, { type: 'usage' }> => e.type === 'usage');

  it('turns running totals on each result into per-turn deltas (stream-json input mode)', () => {
    const { translator, events } = setup();
    // Turn 1: running totals so far.
    translator.handle({
      type: 'result', subtype: 'success', total_cost_usd: 0.05,
      modelUsage: { opus: { inputTokens: 100, cacheReadInputTokens: 900, cacheCreationInputTokens: 0, outputTokens: 40, costUSD: 0.05 } },
    });
    // Turn 2: totals grew, and a subagent on another model appeared.
    translator.handle({
      type: 'result', subtype: 'success', total_cost_usd: 0.08,
      modelUsage: {
        opus: { inputTokens: 150, cacheReadInputTokens: 1900, cacheCreationInputTokens: 0, outputTokens: 70, costUSD: 0.07 },
        haiku: { inputTokens: 300, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 10, costUSD: 0.01 },
      },
    });
    expect(usageEvents(events)).toEqual([
      { type: 'usage', inputTokens: 1000, outputTokens: 40, costUsd: 0.05 },
      { type: 'usage', inputTokens: 1350, outputTokens: 40, costUsd: expect.closeTo(0.03, 6) },
    ]);
  });

  it('ignores per-message placeholder usage and zeroed results after a crash', () => {
    const { translator, events } = setup();
    translator.handle({ type: 'assistant', message: { id: 'm', usage: { input_tokens: 500, output_tokens: 1 }, content: [] } });
    translator.handle({ type: 'result', subtype: 'success', total_cost_usd: 0.02, modelUsage: { m: { inputTokens: 500, outputTokens: 20, costUSD: 0.02 } } });
    translator.handle({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0, modelUsage: {} });
    expect(usageEvents(events)).toEqual([{ type: 'usage', inputTokens: 500, outputTokens: 20, costUsd: 0.02 }]);
  });

  it('falls back to per-turn usage plus running cost on CLIs without modelUsage', () => {
    const { translator, events } = setup();
    translator.handle({ type: 'result', subtype: 'success', total_cost_usd: 0.01, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } });
    translator.handle({ type: 'result', subtype: 'success', total_cost_usd: 0.03, usage: { input_tokens: 20, output_tokens: 7 } });
    expect(usageEvents(events)).toEqual([
      { type: 'usage', inputTokens: 100, outputTokens: 5, costUsd: 0.01 },
      { type: 'usage', inputTokens: 20, outputTokens: 7, costUsd: expect.closeTo(0.02, 6) },
    ]);
  });

  it('reports rate limit events and routes control responses', () => {
    const responses: unknown[] = [];
    const events: BackendEvent[] = [];
    const translator = new ClaudeStreamTranslator((e) => events.push(e), () => undefined, (id, ok, payload) => responses.push({ id, ok, payload }));
    translator.handle({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: 1800000000, utilization: 0.86 } });
    translator.handle({ type: 'rate_limit_event', rate_limit_info: { status: 'bogus' } });
    translator.handle({ type: 'control_response', response: { subtype: 'success', request_id: 'r9', response: { ok: 1 } } });
    expect(events).toEqual([{ type: 'rateLimit', info: { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: 1800000000, utilization: 0.86 } }]);
    expect(responses).toEqual([{ id: 'r9', ok: true, payload: { ok: 1 } }]);
  });
});
