import type { FastifyInstance } from 'fastify';
import type { UsageReport } from '@relay/protocol';
import type { LimitsService } from '../../usage/LimitsService.js';
import type { UsageLedger } from '../../usage/UsageLedger.js';

export function registerUsageRoutes(app: FastifyInstance, ledger: UsageLedger, limits: LimitsService): void {
  /** Daily totals plus the latest plan limits. Also kicks off a limits refresh if stale. */
  app.get<{ Querystring: { days?: string } }>('/api/usage', async (request): Promise<UsageReport> => {
    const days = Math.min(90, Math.max(1, Number(request.query.days) || 14));
    void limits.refresh(); // answers arrive as a limits.changed event
    return { days: ledger.report(days), limits: limits.current() };
  });

  /** Ask Claude Code for fresh plan limits now (takes a few seconds). */
  app.post('/api/usage/limits/refresh', async () => ({ limits: await limits.refresh(true) }));
}
