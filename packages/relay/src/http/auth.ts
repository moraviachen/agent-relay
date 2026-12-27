import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { HttpError } from './errors.js';

/**
 * Milestone 2 stand-in for real sign-in: every /api request needs
 * `Authorization: Bearer <dev token>`. GitHub sign-in replaces it in milestone 5.
 */
export function registerDevTokenAuth(app: FastifyInstance, token: string, publicRoutes: string[] = []): void {
  const expected = Buffer.from(`Bearer ${token}`);
  app.addHook('onRequest', async (request) => {
    const path = request.url.split('?')[0]!;
    if (!path.startsWith('/api/') || publicRoutes.includes(path)) return;
    const given = Buffer.from(request.headers.authorization ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new HttpError(401, 'unauthorized', 'Missing or wrong token');
    }
  });
}
