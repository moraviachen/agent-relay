import type { LimitStatus, PlanLimits, PlanLimitWindow } from '@relay/protocol';
import type { ClaudeUsageReply } from '../backends/claude/usageProbe.js';
import type { RateLimitInfo } from '../backends/types.js';

const LABELS: Record<string, string> = {
  five_hour: '5-hour session',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
  seven_day_overage_included: 'Weekly · extra usage',
  overage: 'Extra usage',
};

const ORDER = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];
const PROBE_MAX_AGE_MS = 60_000;

export function windowLabel(id: string): string {
  return LABELS[id] ?? id.replace(/_/g, ' ');
}

/**
 * Keeps the latest picture of Claude plan limits, from two sources:
 *  - Claude Code's `/usage` data (percent used for every window), fetched on demand
 *  - `rate_limit_event`s seen during sessions (warnings and blocks, as they happen)
 */
export class LimitsService {
  private limits: PlanLimits | null = null;
  private probing: Promise<PlanLimits | null> | undefined;
  private lastProbeAt = 0;

  constructor(
    private readonly probe: () => Promise<ClaudeUsageReply | undefined>,
    private readonly onChange: (limits: PlanLimits) => void,
  ) {}

  current(): PlanLimits | null {
    return this.limits;
  }

  /** Refresh from Claude Code if the last check is older than a minute (or `force`). */
  refresh(force = false): Promise<PlanLimits | null> {
    if (this.probing) return this.probing;
    if (!force && Date.now() - this.lastProbeAt < PROBE_MAX_AGE_MS) return Promise.resolve(this.limits);
    this.lastProbeAt = Date.now();
    this.probing = this.probe()
      .then((reply) => {
        if (reply) this.applyUsageReply(reply);
        else if (!this.limits) {
          this.set({
            source: 'events',
            updatedAt: new Date().toISOString(),
            windows: [],
            note: "Claude Code didn't report plan limits. They'll appear after Claude hits a warning, or run /usage in Terminal.",
          });
        }
        return this.limits;
      })
      .finally(() => {
        this.probing = undefined;
      });
    return this.probing;
  }

  applyUsageReply(reply: ClaudeUsageReply): void {
    if (!reply.rate_limits_available || !reply.rate_limits) {
      this.set({
        source: 'usage',
        updatedAt: new Date().toISOString(),
        subscriptionType: reply.subscription_type ?? null,
        windows: [],
        note: 'Plan limits only apply to Claude subscriptions (not API keys).',
      });
      return;
    }
    const previous = new Map((this.limits?.windows ?? []).map((w) => [w.id, w]));
    const windows: PlanLimitWindow[] = [];
    const limits = reply.rate_limits;
    for (const id of ORDER) {
      const data = limits[id as keyof typeof limits] as { utilization: number | null; resets_at: string | null } | null | undefined;
      if (!data || (data.utilization === null && !data.resets_at)) continue;
      windows.push({
        id,
        label: windowLabel(id),
        utilization: data.utilization,
        resetsAt: data.resets_at,
        status: statusFor(data.utilization, previous.get(id)?.status),
      });
    }
    for (const scoped of limits.model_scoped ?? []) {
      windows.push({
        id: `model:${scoped.display_name}`,
        label: `Weekly · ${scoped.display_name}`,
        utilization: scoped.utilization,
        resetsAt: scoped.resets_at,
        status: statusFor(scoped.utilization),
      });
    }
    this.set({ source: 'usage', updatedAt: new Date().toISOString(), subscriptionType: reply.subscription_type, windows });
  }

  /** A warning or block reported mid-session. Always wins for its window until the next refresh. */
  applyRateLimitEvent(info: RateLimitInfo): void {
    const id = info.rateLimitType ?? 'five_hour';
    const utilization =
      typeof info.utilization === 'number' ? (info.utilization <= 1 ? info.utilization * 100 : info.utilization) : null;
    const windows = [...(this.limits?.windows ?? [])];
    const index = windows.findIndex((w) => w.id === id);
    const existing = index >= 0 ? windows[index] : undefined;
    const updated: PlanLimitWindow = {
      id,
      label: windowLabel(id),
      utilization: utilization ?? existing?.utilization ?? null,
      resetsAt: info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : existing?.resetsAt ?? null,
      status: info.status,
    };
    // Plain "allowed" without numbers tells us nothing new.
    if (info.status === 'allowed' && !existing && utilization === null) return;
    if (index >= 0) windows[index] = updated;
    else windows.push(updated);
    windows.sort((a, b) => rank(a.id) - rank(b.id));
    this.set({
      source: this.limits?.source ?? 'events',
      updatedAt: new Date().toISOString(),
      subscriptionType: this.limits?.subscriptionType,
      windows,
    });
  }

  private set(limits: PlanLimits): void {
    this.limits = limits;
    this.onChange(limits);
  }
}

function rank(id: string): number {
  const index = ORDER.indexOf(id);
  return index < 0 ? ORDER.length : index;
}

/** Without an explicit event, treat 80%+ as a warning and 100% as blocked. */
function statusFor(utilization: number | null, previous?: LimitStatus): LimitStatus | undefined {
  if (utilization === null) return previous;
  if (utilization >= 100) return 'rejected';
  if (utilization >= 80) return 'allowed_warning';
  return 'allowed';
}
