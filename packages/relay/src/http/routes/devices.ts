import { CreatePairingCodeBody, PairDeviceBody } from '@relay/protocol/v2';
import type { FastifyInstance } from 'fastify';
import type { DaemonHub } from '../../hub/DaemonHub.js';
import type { DeviceStore } from '../../store/DeviceStore.js';
import { parse } from '../errors.js';

/** The one route a daemon calls without the dev token: the pairing code is its credential. */
export const PAIR_ROUTE = '/api/devices/pair';

export function registerDeviceRoutes(app: FastifyInstance, devices: DeviceStore, hub: DaemonHub): void {
  app.post('/api/devices/pairing-codes', async (request, reply) => {
    const { name } = parse(CreatePairingCodeBody, request.body);
    return reply.status(201).send(devices.createPairingCode(name));
  });

  // Public (the one-time code is the credential), so keep guessing slow.
  app.post(PAIR_ROUTE, { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    return reply.status(201).send(devices.pair(parse(PairDeviceBody, request.body)));
  });

  app.get('/api/devices', async () => devices.list(hub.isOnline));

  app.post<{ Params: { id: string } }>('/api/devices/:id/revoke', async (request) => {
    const device = devices.revoke(request.params.id, hub.isOnline);
    hub.disconnect(device.id, 'device revoked');
    return { ...device, online: false };
  });
}
