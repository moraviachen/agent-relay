import type { RelayEventV2 } from '@relay/protocol/v2';
import type { Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RelayStore } from '../../store/RelayStore.js';
import { parse } from '../errors.js';

const Cursor = z.coerce.number().int().min(0).default(0);
const PAGE = 500;

/**
 * Server-Sent Events from the `events` table. A client resumes where it left
 * off with `?after=<seq>` or the standard `Last-Event-ID` header, so a dropped
 * connection loses nothing: it gets the backlog first, then live events.
 * `?after=now` skips the backlog (for a client that loads snapshots itself).
 */
export function registerEventRoutes(app: FastifyInstance, store: RelayStore, heartbeatMs = 25_000): void {
  // Streams never finish on their own, so drop their connections when the
  // server shuts down (otherwise close() waits for every client to hang up).
  const sockets = new Set<Socket>();
  app.addHook('preClose', async () => {
    for (const socket of sockets) socket.destroy();
  });

  app.get<{ Querystring: { after?: string } }>('/api/events', (request, reply) => {
    const after = request.query.after ?? request.headers['last-event-id'] ?? 0;
    let last = after === 'now' ? store.latestEventSeq() : parse(Cursor, after);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      // One stream per connection: never reuse it, so ending the stream frees the socket.
      connection: 'close',
      'x-accel-buffering': 'no',
    });
    raw.write('retry: 3000\n\n');

    const send = (event: RelayEventV2) => {
      if (event.type === 'chat.message.progress') {
        // Live only: no id, so it never moves the client's resume point.
        raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        return;
      }
      if (event.seq <= last) return;
      last = event.seq;
      raw.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };

    // Backlog, then live. Both happen in this one synchronous block (the store
    // is synchronous), so no write can land between them and nothing is missed.
    for (;;) {
      const page = store.eventsAfter(last, PAGE);
      page.forEach(send);
      if (page.length < PAGE) break;
    }
    const unsubscribe = store.subscribe(send);
    const heartbeat = setInterval(() => raw.write(': ping\n\n'), heartbeatMs);

    const socket = request.raw.socket;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
}
