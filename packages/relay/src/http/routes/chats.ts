import { CreateChatBody, SendChatBody } from '@relay/protocol/v2';
import type { FastifyInstance } from 'fastify';
import type { DaemonHub } from '../../hub/DaemonHub.js';
import type { RelayStore } from '../../store/RelayStore.js';
import { HttpError, parse } from '../errors.js';

/** Chats: talk to one agent on one machine, with no project and no tools. */
export function registerChatRoutes(app: FastifyInstance, store: RelayStore, hub: DaemonHub): void {
  const limit = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

  app.get('/api/chats', async () => store.listChats());

  app.post('/api/chats', limit, async (request, reply) => {
    const chat = store.createChat(parse(CreateChatBody, request.body), 'user');
    return reply.status(201).send(chat);
  });

  app.get<{ Params: { id: string } }>('/api/chats/:id', async (request) => {
    const chat = store.getChat(request.params.id);
    if (!chat) throw new HttpError(404, 'not_found', `no chat ${request.params.id}`);
    return chat;
  });

  app.post<{ Params: { id: string } }>('/api/chats/:id/messages', limit, async (request, reply) => {
    const { text } = parse(SendChatBody, request.body);
    return reply.status(201).send(store.sendChatMessage(request.params.id, text, 'user'));
  });

  app.post<{ Params: { id: string; turnId: string } }>('/api/chats/:id/messages/:turnId/retry', limit, async (request) =>
    store.retryChatTurn(request.params.id, request.params.turnId, 'user'),
  );

  app.delete<{ Params: { id: string } }>('/api/chats/:id', async (request, reply) => {
    const running = store.deleteChat(request.params.id, 'user');
    hub.cancelChatTurns(running, 'the chat was deleted');
    return reply.status(204).send();
  });
}
