import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { DAEMON_PROTOCOL_VERSION } from '@relay/protocol/v2';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Db } from './db/database.js';
import { DaemonHub, type HubOptions } from './hub/DaemonHub.js';
import { registerAuth, type AuthOptions } from './http/auth.js';
import { registerErrorHandler } from './http/errors.js';
import { registerChatRoutes } from './http/routes/chats.js';
import { registerDevRoutes } from './http/routes/dev.js';
import { PUBLIC_DEVICE_ROUTES, registerDeviceRoutes } from './http/routes/devices.js';
import { registerEventRoutes } from './http/routes/events.js';
import { registerJobRoutes } from './http/routes/jobs.js';
import { AuthStore } from './store/AuthStore.js';
import { DeviceStore } from './store/DeviceStore.js';
import { RelayStore } from './store/RelayStore.js';

export interface RelayOptions {
  /** An open, migrated database. */
  db: Db;
  /** Shorthand for auth.devToken: a bearer token for scripts and curl. */
  devToken?: string;
  /** Sign-in: GitHub OAuth, the public URL, the dev token. */
  auth?: AuthOptions;
  /** Register /api/dev/* so you can act as a daemon with curl. */
  devEndpoints?: boolean;
  logger?: boolean;
  /** Behind a proxy (Fly.io): take the client's address from X-Forwarded-For. */
  trustProxy?: boolean;
  /** SSE keep-alive interval; tests shorten it. */
  sseHeartbeatMs?: number;
  /** Lease and heartbeat timings; tests shorten them. */
  hub?: Partial<HubOptions>;
  /** The built phone app (packages/web/dist). Served at /, with index.html for every other page. */
  webDist?: string;
}

export interface Relay {
  app: FastifyInstance;
  store: RelayStore;
  devices: DeviceStore;
  auth: AuthStore;
  hub: DaemonHub;
}

/**
 * The v2 relay server, built as a factory so tests can run it in-process.
 * The hub's timers start when the app is ready and stop when it closes.
 */
export function createRelay(options: RelayOptions): Relay {
  const app = Fastify({ logger: options.logger ?? false, trustProxy: options.trustProxy ?? false });
  const store = new RelayStore(options.db);
  const devices = new DeviceStore(options.db);
  const auth = new AuthStore(options.db);
  const hub = new DaemonHub(store, devices, app.log, options.hub);
  const authOptions: AuthOptions = { devToken: options.devToken, ...options.auth, publicRoutes: PUBLIC_DEVICE_ROUTES };
  const secure = authOptions.publicUrl?.startsWith('https://') ?? false;

  registerErrorHandler(app);
  void app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: secure ? [] : null,
      },
    },
    strictTransportSecurity: secure ? { maxAge: 31_536_000 } : false,
  });
  void app.register(rateLimit, { global: false });
  void app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

  void app.register(async (scope) => {
    scope.get('/healthz', async () => ({ ok: true, daemonProtocol: DAEMON_PROTOCOL_VERSION }));
    registerAuth(scope, auth, authOptions);
    registerJobRoutes(scope, store);
    registerChatRoutes(scope, store, hub);
    registerDeviceRoutes(scope, devices, hub, authOptions.publicUrl);
    registerEventRoutes(scope, store, options.sseHeartbeatMs);
    if (options.devEndpoints) registerDevRoutes(scope, store);
    scope.get('/daemon', { websocket: true }, (socket) => hub.accept(socket));
    if (options.webDist) registerWebApp(scope, options.webDist);
  });

  app.addHook('onReady', async () => hub.start());
  app.addHook('preClose', async () => hub.stop());
  return { app, store, devices, auth, hub };
}

/** Paths the app's pages never use: unknown ones there stay JSON 404s. */
const NOT_PAGES = /^\/(api|auth|daemon|healthz)(\/|$)/;

function registerWebApp(scope: FastifyInstance, root: string): void {
  void scope.register(fastifyStatic, {
    root,
    index: 'index.html',
    // Hashed bundles never change; the page itself must always be fresh.
    setHeaders: (reply, path) => {
      reply.header('cache-control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });
  scope.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0]!;
    if ((request.method === 'GET' || request.method === 'HEAD') && !NOT_PAGES.test(path) && !/\.[a-z0-9]+$/i.test(path)) {
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    }
    return reply.status(404).send({ error: 'not_found', message: `No route ${request.method} ${path}` });
  });
}
