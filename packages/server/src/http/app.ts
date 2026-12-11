import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { API_VERSION, type ServerInfo } from '@relay/protocol';
import { isAuthorized } from '../auth.js';
import type { BackendRegistry } from '../backends/registry.js';
import type { DelegationService } from '../delegation/DelegationService.js';
import type { LimitsService } from '../usage/LimitsService.js';
import type { UsageLedger } from '../usage/UsageLedger.js';
import type { EventHub } from '../events/EventHub.js';
import { HttpError, type SessionManager } from '../sessions/SessionManager.js';
import { registerEventRoutes } from './routes/events.js';
import { registerMcpRoutes } from './routes/mcp.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerUsageRoutes } from './routes/usage.js';

export interface AppDeps {
  token: string;
  sessions: SessionManager;
  backends: BackendRegistry;
  hub: EventHub;
  /** Enables the per-session MCP endpoint used for delegation. */
  delegation?: DelegationService;
  usage?: { ledger: UsageLedger; limits: LimitsService };
  serverInfo: Omit<ServerInfo, 'apiVersion' | 'hostname' | 'name'>;
  /** Built web UI to serve, if present. */
  webDist?: string;
  logger?: boolean;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.logger ?? false,
    bodyLimit: 1024 * 1024,
    // Live-update streams never end on their own; drop them on close instead of waiting forever.
    forceCloseConnections: true,
  });

  // Every /api route except health needs the bearer token.
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/') || request.url === '/api/health') return;
    if (!isAuthorized(request.headers.authorization, deps.token)) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    const status = error instanceof HttpError ? error.statusCode : error.statusCode ?? 500;
    if (status >= 500) app.log.error(error);
    const code = error instanceof HttpError ? error.code : undefined;
    reply.code(status).send({ error: status >= 500 ? 'Internal error' : error.message, code });
  });

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/info', async (): Promise<ServerInfo> => ({
    name: 'Agent Relay',
    apiVersion: API_VERSION,
    hostname: hostname(),
    ...deps.serverInfo,
  }));

  app.get('/api/backends', async () => deps.backends.list());

  registerSessionRoutes(app, deps.sessions);
  registerEventRoutes(app, deps.hub);
  if (deps.delegation) registerMcpRoutes(app, deps.delegation);
  if (deps.usage) registerUsageRoutes(app, deps.usage.ledger, deps.usage.limits);

  if (deps.webDist && existsSync(deps.webDist)) {
    // Wildcard mode looks files up per request, so a rebuilt UI is served without a restart.
    await app.register(fastifyStatic, { root: deps.webDist });
    // Single-page app: unknown non-API paths get index.html.
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/') || request.url.startsWith('/mcp/')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}
