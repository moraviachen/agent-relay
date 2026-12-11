import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { UsageDay, UsageTotals } from '@relay/protocol';

interface DayRecord {
  remote: UsageTotals;
  local: UsageTotals;
}

interface LedgerFile {
  version: 1;
  days: Record<string, DayRecord>;
}

const KEEP_DAYS = 400;
const SAVE_DEBOUNCE_MS = 2000;

const zero = (): UsageTotals => ({ inputTokens: 0, outputTokens: 0, costUsd: 0 });

/** YYYY-MM-DD in the Mac's local time zone. */
export function localDate(at: Date = new Date()): string {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, '0');
  const d = String(at.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Daily token totals, split into Claude (remote) and local models, saved to
 * ~/.agent-relay/usage.json. Survives restarts and deleted sessions.
 */
export class UsageLedger {
  private data: LedgerFile;
  private saveTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly path: string | undefined,
    private readonly onChange: () => void = () => undefined,
  ) {
    this.data = { version: 1, days: {} };
    if (path && existsSync(path)) {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as LedgerFile;
        if (parsed.version === 1 && parsed.days) this.data = parsed;
      } catch {
        // A corrupt ledger starts over rather than blocking startup.
      }
    }
  }

  record(isLocal: boolean, delta: UsageTotals, at: Date = new Date()): void {
    if (!delta.inputTokens && !delta.outputTokens && !delta.costUsd) return;
    const key = localDate(at);
    const day = (this.data.days[key] ??= { remote: zero(), local: zero() });
    const bucket = isLocal ? day.local : day.remote;
    bucket.inputTokens += delta.inputTokens;
    bucket.outputTokens += delta.outputTokens;
    // Claude Code prices unknown local models at 0 anyway; force it so estimates stay honest.
    bucket.costUsd += isLocal ? 0 : delta.costUsd;
    this.scheduleSave();
    this.onChange();
  }

  /** The last `count` days including today, oldest first, zeros filled in. */
  report(count: number, today: Date = new Date()): UsageDay[] {
    const days: UsageDay[] = [];
    for (let i = count - 1; i >= 0; i--) {
      const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const key = localDate(date);
      const record = this.data.days[key];
      days.push({ date: key, remote: { ...(record?.remote ?? zero()) }, local: { ...(record?.local ?? zero()) } });
    }
    return days;
  }

  flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.save();
  }

  private scheduleSave(): void {
    if (!this.path || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.save();
    }, SAVE_DEBOUNCE_MS);
  }

  private save(): void {
    if (!this.path) return;
    const keys = Object.keys(this.data.days).sort();
    for (const old of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete this.data.days[old];
    writeFileSync(this.path, JSON.stringify(this.data), { mode: 0o600 });
  }
}
