import type { FastifyInstance } from 'fastify';
import type {
  CreateSessionRequest,
  DecideApprovalRequest,
  SendMessageRequest,
  SessionDetail,
} from '@relay/protocol';
import { HttpError, type SessionManager } from '../../sessions/SessionManager.js';

type IdParams = { id: string };

export function registerSessionRoutes(app: FastifyInstance, sessions: SessionManager): void {
  app.get('/api/sessions', async () => sessions.list());

  app.post<{ Body: CreateSessionRequest }>('/api/sessions', async (request, reply) => {
    const body = request.body ?? ({} as CreateSessionRequest);
    if (typeof body.backend !== 'string') throw new HttpError(400, 'backend is required');
    const session = await sessions.create(body);
    if (typeof body.prompt === 'string' && body.prompt.trim()) session.send(body.prompt.trim());
    reply.code(201);
    return session.getDetail() satisfies SessionDetail;
  });

  app.get<{ Params: IdParams }>('/api/sessions/:id', async (request) => sessions.get(request.params.id).getDetail());

  app.delete<{ Params: IdParams }>('/api/sessions/:id', async (request, reply) => {
    await sessions.remove(request.params.id);
    reply.code(204);
  });

  app.post<{ Params: IdParams; Body: SendMessageRequest }>('/api/sessions/:id/messages', async (request, reply) => {
    const text = request.body?.text;
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'text is required');
    sessions.get(request.params.id).send(text.trim());
    reply.code(202);
    return { ok: true };
  });

  app.post<{ Params: IdParams & { itemId: string }; Body: DecideApprovalRequest }>(
    '/api/sessions/:id/approvals/:itemId',
    async (request) => {
      const { decision, message, remember } = request.body ?? ({} as DecideApprovalRequest);
      if (decision !== 'allow' && decision !== 'deny') throw new HttpError(400, 'decision must be allow or deny');
      if (remember !== undefined && remember !== 'command' && remember !== 'tool') {
        throw new HttpError(400, 'remember must be "command" or "tool"');
      }
      const ok = sessions.get(request.params.id).decide(request.params.itemId, decision, message, remember);
      // 409: already decided, cancelled, or the agent restarted. Never retried automatically.
      if (!ok) throw new HttpError(409, 'This approval is no longer pending');
      return { ok: true };
    },
  );

  app.delete<{ Params: IdParams & { ruleId: string } }>('/api/sessions/:id/auto-allow/:ruleId', async (request, reply) => {
    if (!sessions.get(request.params.id).removeRule(request.params.ruleId)) throw new HttpError(404, 'Rule not found');
    reply.code(204);
  });

  app.post<{ Params: IdParams }>('/api/sessions/:id/interrupt', async (request) => {
    sessions.get(request.params.id).interrupt();
    return { ok: true };
  });

  app.post<{ Params: IdParams }>('/api/sessions/:id/stop', async (request) => {
    await sessions.get(request.params.id).stop();
    return { ok: true };
  });
}
