import type { FastifyInstance } from 'fastify';
import type { EventHub } from '../../events/EventHub.js';

const HEARTBEAT_MS = 20_000;

/**
 * GET /api/events: one Server-Sent Events stream carrying every change.
 * Clients use fetch() (not EventSource) so they can send the Authorization header.
 * On (re)connect, clients refetch snapshots; events are idempotent upserts.
 */
export function registerEventRoutes(app: FastifyInstance, hub: EventHub): void {
  app.get('/api/events', (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const unsubscribe = hub.subscribe((envelope) => {
      res.write(`id: ${envelope.seq}\ndata: ${JSON.stringify(envelope)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
}
