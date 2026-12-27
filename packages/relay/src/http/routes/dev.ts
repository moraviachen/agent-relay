import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RelayStore } from '../../store/RelayStore.js';
import { parse } from '../errors.js';

const Claim = z.object({
  deviceId: z.string().min(1).max(100).default('dev'),
  leaseMs: z.number().int().min(1000).max(3_600_000).default(60_000),
});
const Attempt = z.object({ attempt: z.number().int().min(1) });
const Succeed = Attempt.extend({ output: z.unknown() });
const Fail = Attempt.extend({ error: z.string().min(1).max(4000) });

/**
 * Lets you play the part of a Mac daemon with curl until the real daemon
 * exists (milestone 3). Only registered when RELAY_DEV_ENDPOINTS=1.
 */
export function registerDevRoutes(app: FastifyInstance, store: RelayStore): void {
  app.post('/api/dev/claim', async (request, reply) => {
    const { deviceId, leaseMs } = parse(Claim, request.body);
    const step = store.claimStep(deviceId, leaseMs);
    return step ? step : reply.status(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/dev/steps/:id/start', async (request) => {
    const { attempt } = parse(Attempt, request.body);
    return store.startStep(request.params.id, attempt, 'device:dev');
  });

  app.post<{ Params: { id: string } }>('/api/dev/steps/:id/succeed', async (request) => {
    const { attempt, output } = parse(Succeed, request.body);
    return store.succeedStep(request.params.id, attempt, output, 'device:dev');
  });

  app.post<{ Params: { id: string } }>('/api/dev/steps/:id/fail', async (request) => {
    const { attempt, error } = parse(Fail, request.body);
    return store.failStep(request.params.id, attempt, error, 'device:dev');
  });

  app.post('/api/dev/expire', async () => ({ expired: store.expireLeases() }));
}
