import websocket from '@fastify/websocket';
import { DAEMON_PROTOCOL_VERSION } from '@relay/protocol/v2';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Db } from './db/database.js';
import { DaemonHub, type HubOptions } from './hub/DaemonHub.js';
import { registerDevTokenAuth } from './http/auth.js';
import { registerErrorHandler } from './http/errors.js';
import { registerDevRoutes } from './http/routes/dev.js';
import { PAIR_ROUTE, registerDeviceRoutes } from './http/routes/devices.js';
import { registerEventRoutes } from './http/routes/events.js';
import { registerJobRoutes } from './http/routes/jobs.js';
import { DeviceStore } from './store/DeviceStore.js';
import { RelayStore } from './store/RelayStore.js';

export interface RelayOptions {
  /** An open, migrated database. */
  db: Db;
  /** Bearer token for /api (milestone 2 stand-in for sign-in). */
  devToken: string;
  /** Register /api/dev/* so you can act as a daemon with curl. */
  devEndpoints?: boolean;
  logger?: boolean;
  /** SSE keep-alive interval; tests shorten it. */
  sseHeartbeatMs?: number;
  /** Lease and heartbeat timings; tests shorten them. */
  hub?: Partial<HubOptions>;
}

export interface Relay {
  app: FastifyInstance;
  store: RelayStore;
  devices: DeviceStore;
  hub: DaemonHub;
}

/**
 * The v2 relay server, built as a factory so tests can run it in-process.
 * The hub's timers start when the app is ready and stop when it closes.
 */
export function createRelay(options: RelayOptions): Relay {
  const app = Fastify({ logger: options.logger ?? false });
  const store = new RelayStore(options.db);
  const devices = new DeviceStore(options.db);
  const hub = new DaemonHub(store, devices, app.log, options.hub);

  registerErrorHandler(app);
  registerDevTokenAuth(app, options.devToken, [PAIR_ROUTE]);

  app.get('/healthz', async () => ({ ok: true, daemonProtocol: DAEMON_PROTOCOL_VERSION }));
  registerJobRoutes(app, store);
  registerDeviceRoutes(app, devices, hub);
  registerEventRoutes(app, store, options.sseHeartbeatMs);
  if (options.devEndpoints) registerDevRoutes(app, store);

  void app.register(websocket, { options: { maxPayload: 1024 * 1024 } });
  void app.register(async (scope) => {
    scope.get('/daemon', { websocket: true }, (socket) => hub.accept(socket));
  });

  app.addHook('onReady', async () => hub.start());
  app.addHook('preClose', async () => hub.stop());
  return { app, store, devices, hub };
}
