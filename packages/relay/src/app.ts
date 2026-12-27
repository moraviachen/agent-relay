import { DAEMON_PROTOCOL_VERSION } from '@relay/protocol/v2';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerDevTokenAuth } from './http/auth.js';
import { registerErrorHandler } from './http/errors.js';
import { registerDevRoutes } from './http/routes/dev.js';
import { registerEventRoutes } from './http/routes/events.js';
import { registerJobRoutes } from './http/routes/jobs.js';
import type { RelayStore } from './store/RelayStore.js';

export interface RelayOptions {
  store: RelayStore;
  /** Bearer token for /api (milestone 2 stand-in for sign-in). */
  devToken: string;
  /** Register /api/dev/* so you can act as a daemon with curl. */
  devEndpoints?: boolean;
  logger?: boolean;
  /** SSE keep-alive interval; tests shorten it. */
  heartbeatMs?: number;
}

/**
 * The v2 relay server. Built as a factory so tests can run it in-process.
 * Milestone 2: projects, jobs, the event stream and dev worker endpoints; the
 * daemon hub arrives in milestone 3.
 */
export function buildRelay(options: RelayOptions): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });
  registerErrorHandler(app);
  registerDevTokenAuth(app, options.devToken);

  app.get('/healthz', async () => ({ ok: true, daemonProtocol: DAEMON_PROTOCOL_VERSION }));
  registerJobRoutes(app, options.store);
  registerEventRoutes(app, options.store, options.heartbeatMs);
  if (options.devEndpoints) registerDevRoutes(app, options.store);
  return app;
}
