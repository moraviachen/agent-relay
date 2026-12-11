import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { probeClaudeUsage } from '../src/backends/claude/usageProbe.js';
import { defaultAgents } from '../src/config.js';
import { LimitsService } from '../src/usage/LimitsService.js';
import { localDate, UsageLedger } from '../src/usage/UsageLedger.js';

describe('UsageLedger', () => {
  it('splits Claude and local, fills empty days, and never prices local tokens', () => {
    const ledger = new UsageLedger(undefined);
    const today = new Date(2026, 10, 28, 15, 0);
    const yesterday = new Date(2026, 10, 27, 23, 59);
    ledger.record(false, { inputTokens: 1000, outputTokens: 100, costUsd: 0.12 }, today);
    ledger.record(true, { inputTokens: 5000, outputTokens: 400, costUsd: 9.99 }, today);
    ledger.record(false, { inputTokens: 10, outputTokens: 1, costUsd: 0.01 }, yesterday);
    const days = ledger.report(3, today);
    expect(days.map((d) => d.date)).toEqual(['2026-11-26', '2026-11-27', '2026-11-28']);
    expect(days[0]).toMatchObject({ remote: { inputTokens: 0 }, local: { inputTokens: 0 } });
    expect(days[1]!.remote).toEqual({ inputTokens: 10, outputTokens: 1, costUsd: 0.01 });
    expect(days[2]).toEqual({
      date: '2026-11-28',
      remote: { inputTokens: 1000, outputTokens: 100, costUsd: 0.12 },
      local: { inputTokens: 5000, outputTokens: 400, costUsd: 0 },
    });
  });

  it('persists across restarts', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ledger-')), 'usage.json');
    const ledger = new UsageLedger(path);
    ledger.record(false, { inputTokens: 42, outputTokens: 7, costUsd: 0.5 });
    ledger.flush();
    const reopened = new UsageLedger(path);
    expect(reopened.report(1)[0]!.remote).toEqual({ inputTokens: 42, outputTokens: 7, costUsd: 0.5 });
    expect(reopened.report(1)[0]!.date).toBe(localDate());
  });
});

describe('LimitsService', () => {
  it("maps Claude Code's /usage reply into windows with statuses", async () => {
    const changes = vi.fn();
    const service = new LimitsService(async () => ({
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 86, resets_at: '2026-11-29T02:40:00Z' },
        seven_day: { utilization: 31, resets_at: '2026-12-02T17:00:00Z' },
        seven_day_opus: null,
        model_scoped: [{ display_name: 'Fable', utilization: 100, resets_at: null }],
      },
    }), changes);
    const limits = await service.refresh(true);
    expect(limits).toMatchObject({ source: 'usage', subscriptionType: 'max' });
    expect(limits!.windows).toEqual([
      { id: 'five_hour', label: '5-hour session', utilization: 86, resetsAt: '2026-11-29T02:40:00Z', status: 'allowed_warning' },
      { id: 'seven_day', label: 'Weekly', utilization: 31, resetsAt: '2026-12-02T17:00:00Z', status: 'allowed' },
      { id: 'model:Fable', label: 'Weekly · Fable', utilization: 100, resetsAt: null, status: 'rejected' },
    ]);
    expect(changes).toHaveBeenCalledTimes(1);
    // A second refresh within a minute reuses the answer.
    await service.refresh();
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('merges limit events from sessions, even without a /usage answer', async () => {
    const service = new LimitsService(async () => undefined, () => undefined);
    await service.refresh(true);
    expect(service.current()?.note).toMatch(/didn't report/);
    service.applyRateLimitEvent({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1795900000 });
    service.applyRateLimitEvent({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.9 });
    expect(service.current()!.windows).toEqual([
      { id: 'five_hour', label: '5-hour session', utilization: null, resetsAt: new Date(1795900000 * 1000).toISOString(), status: 'rejected' },
      { id: 'seven_day', label: 'Weekly', utilization: 90, resetsAt: null, status: 'allowed_warning' },
    ]);
  });

  it('explains when plan limits do not apply (API key)', async () => {
    const service = new LimitsService(async () => ({ rate_limits_available: false, rate_limits: null, subscription_type: null }), () => undefined);
    expect((await service.refresh(true))?.note).toMatch(/subscriptions/);
  });
});

describe('probeClaudeUsage', () => {
  const fakeCli = (body: string) => {
    const path = join(mkdtempSync(join(tmpdir(), 'cli-')), 'fake-claude');
    writeFileSync(path, `#!/usr/bin/env node\n${body}`);
    chmodSync(path, 0o755);
    return path;
  };

  it('sends get_usage and returns the matching reply', async () => {
    const cli = fakeCli(`
      const rl = require('readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const m = JSON.parse(line);
        if (m.type === 'control_request' && m.request.subtype === 'get_usage' && m.request.skip_behaviors) {
          process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'someone-else', response: {} } }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id,
            response: { subscription_type: 'pro', rate_limits_available: true, rate_limits: { five_hour: { utilization: 12, resets_at: null } } } } }) + '\\n');
        }
      });
      rl.on('close', () => process.exit(0));`);
    const [claude] = defaultAgents({ command: cli });
    const reply = await probeClaudeUsage(claude!);
    expect(reply).toMatchObject({ subscription_type: 'pro', rate_limits: { five_hour: { utilization: 12 } } });
  });

  it('gives up quietly on errors, exits and timeouts', async () => {
    const errorCli = fakeCli(`
      require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const m = JSON.parse(line);
        process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Unknown subtype' } }) + '\\n');
      });`);
    const exitCli = fakeCli(`process.exit(1);`);
    const silentCli = fakeCli(`setInterval(() => {}, 1000);`);
    const [a] = defaultAgents({ command: errorCli });
    const [b] = defaultAgents({ command: exitCli });
    const [c] = defaultAgents({ command: silentCli });
    expect(await probeClaudeUsage(a!)).toBeUndefined();
    expect(await probeClaudeUsage(b!)).toBeUndefined();
    expect(await probeClaudeUsage(c!, 500)).toBeUndefined();
    expect(await probeClaudeUsage({ ...a!, command: 'definitely-missing-cli-xyz' })).toBeUndefined();
  });
});
