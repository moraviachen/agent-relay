import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { HttpError } from './errors.js';

/**
 * Milestone 2 stand-in for real sign-in: every /api request needs
 * `Authorization: Bearer <dev token>`. GitHub sign-in replaces it in milestone 5.
 */
export function registerDevTokenAuth(app: FastifyInstance, token: string): void {
  const expected = Buffer.from(`Bearer ${token}`);
  app.addHook('onRequest', async (request) => {
    if (!request.url.startsWith('/api/')) return;
    const given = Buffer.from(request.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new HttpError(401, 'unauthorized', 'Missing or wrong token');
    }
  });
}
