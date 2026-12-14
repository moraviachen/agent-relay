import { DAEMON_PROTOCOL_VERSION } from '@relay/protocol/v2';
import Fastify, { type FastifyInstance } from 'fastify';

export interface RelayOptions {
  logger?: boolean;
}

/**
 * The v2 relay server. Built as a factory so tests can run it in-process with
 * `app.inject()`. Milestone 1: health check only; jobs, the store and the
 * daemon hub arrive in milestones 2 and 3.
 */
export function buildRelay(options: RelayOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });
  app.get('/healthz', async () => ({ ok: true, daemonProtocol: DAEMON_PROTOCOL_VERSION }));
  return app;
}
