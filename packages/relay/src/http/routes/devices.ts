import {
  ApproveConnectBody,
  CreatePairingCodeBody,
  LookupConnectBody,
  MachineSettingsBody,
  PairDeviceBody,
  PollConnectBody,
  StartConnectBody,
  type StartConnectView,
} from '@relay/protocol/v2';
import { CLOSE } from '@relay/protocol/v2';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DaemonHub } from '../../hub/DaemonHub.js';
import type { DeviceStore } from '../../store/DeviceStore.js';
import { parse } from '../errors.js';

/** Routes a daemon calls without signing in: a one-time code or its own key is the credential. */
export const PAIR_ROUTE = '/api/devices/pair';
export const CONNECT_ROUTE = '/api/devices/connect';
export const CONNECT_POLL_ROUTE = '/api/devices/connect/poll';
export const PUBLIC_DEVICE_ROUTES = [PAIR_ROUTE, CONNECT_ROUTE, CONNECT_POLL_ROUTE];

/** How often a connecting machine should ask for its answer. */
export const CONNECT_POLL_INTERVAL_MS = 3_000;

export function registerDeviceRoutes(app: FastifyInstance, devices: DeviceStore, hub: DaemonHub, publicUrl?: string): void {
  const origin = (request: FastifyRequest) => publicUrl?.replace(/\/+$/, '') ?? `${request.protocol}://${request.headers.host}`;
  const who = (request: FastifyRequest) => request.user?.login ?? 'unknown';

  app.post('/api/devices/pairing-codes', async (request, reply) => {
    const { name } = parse(CreatePairingCodeBody, request.body);
    return reply.status(201).send(devices.createPairingCode(name));
  });

  // Public (the one-time code is the credential), so keep guessing slow.
  app.post(PAIR_ROUTE, { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    return reply.status(201).send(devices.pair(parse(PairDeviceBody, request.body)));
  });

  // --- Connecting without a code -------------------------------------------------

  // Public: a machine that isn't paired yet asks to connect. Rate-limited, and
  // the store caps how many requests can wait at once.
  app.post(CONNECT_ROUTE, { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const started = devices.startConnect(parse(StartConnectBody, request.body));
    const view: StartConnectView = {
      ...started,
      verifyUrl: `${origin(request)}/?connect=${encodeURIComponent(started.code)}`,
      pollIntervalMs: CONNECT_POLL_INTERVAL_MS,
    };
    return reply.status(201).send(view);
  });

  // Public: the machine collects its answer, signing with the key it asked with.
  app.post(CONNECT_POLL_ROUTE, { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request) =>
    devices.pollConnect(parse(PollConnectBody, request.body)),
  );

  // Signed in: find the request behind the code shown on the machine.
  app.post('/api/devices/connect/lookup', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request) =>
    devices.lookupConnect(parse(LookupConnectBody, request.body).code),
  );

  app.get('/api/devices/connect-requests', async () => devices.openConnectRequests());

  app.post<{ Params: { id: string } }>('/api/devices/connect/:id/approve', async (request) => {
    const { name } = parse(ApproveConnectBody, request.body);
    const approved = devices.approveConnect(request.params.id, who(request), name);
    request.log.info(`allowed machine ${approved.name} to connect as device ${approved.deviceId}`);
    return approved;
  });

  app.post<{ Params: { id: string } }>('/api/devices/connect/:id/deny', async (request) =>
    devices.denyConnect(request.params.id, who(request)),
  );

  // --- Paired machines -----------------------------------------------------------

  app.get('/api/devices', async () => devices.list(hub.isOnline));

  // Which agent plans, implements and reviews on this machine.
  app.put<{ Params: { id: string } }>('/api/devices/:id/settings', async (request) =>
    devices.saveSettings(request.params.id, parse(MachineSettingsBody, request.body)),
  );

  // Disconnect / reconnect: the machine stays paired. Steps it was running go
  // back to the queue when their leases run out.
  app.post<{ Params: { id: string } }>('/api/devices/:id/disconnect', async (request) => {
    const device = devices.pause(request.params.id, hub.isOnline);
    hub.disconnect(device.id, 'disconnected from the app', CLOSE.paused);
    return { ...device, online: false };
  });

  app.post<{ Params: { id: string } }>('/api/devices/:id/reconnect', async (request) => devices.resume(request.params.id, hub.isOnline));

  // Only a revoked machine can be deleted.
  app.delete<{ Params: { id: string } }>('/api/devices/:id', async (request, reply) => {
    devices.delete(request.params.id);
    return reply.status(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/devices/:id/revoke', async (request) => {
    const device = devices.revoke(request.params.id, hub.isOnline);
    hub.disconnect(device.id, 'device revoked');
    return { ...device, online: false };
  });
}
