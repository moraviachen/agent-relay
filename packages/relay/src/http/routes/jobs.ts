import {
  ApprovePlanBody,
  CreateJobBody,
  CreateProjectBody,
  DecideApprovalBody,
  ListJobsQuery,
  RequestPlanChangesBody,
} from '@relay/protocol/v2';
import type { FastifyInstance } from 'fastify';
import type { RelayStore } from '../../store/RelayStore.js';
import { HttpError, parse } from '../errors.js';

export function registerJobRoutes(app: FastifyInstance, store: RelayStore): void {
  app.get('/api/projects', async () => store.listProjects());

  app.post('/api/projects', async (request, reply) => {
    const project = store.createProject(parse(CreateProjectBody, request.body));
    return reply.status(201).send(project);
  });

  app.get('/api/jobs', async (request) => store.listJobs(parse(ListJobsQuery, request.query)));

  app.post('/api/jobs', async (request, reply) => {
    const job = store.createJob(parse(CreateJobBody, request.body), 'user', request.user?.sessionId);
    return reply.status(201).send(job);
  });

  app.get<{ Params: { id: string } }>('/api/jobs/:id', async (request) => {
    const job = store.getJob(request.params.id);
    if (!job) throw new HttpError(404, 'not_found', `no job ${request.params.id}`);
    return job;
  });

  app.post<{ Params: { id: string } }>('/api/jobs/:id/cancel', async (request) => store.cancelJob(request.params.id, 'user'));

  app.post<{ Params: { id: string } }>('/api/jobs/:id/plan/approve', async (request) => {
    const { tasks } = parse(ApprovePlanBody, request.body);
    return store.approvePlan(request.params.id, tasks, 'user');
  });

  app.post<{ Params: { id: string; approvalId: string } }>('/api/jobs/:id/approvals/:approvalId', async (request) => {
    const { decision, message } = parse(DecideApprovalBody, request.body);
    return store.decideApproval(request.params.id, request.params.approvalId, decision, message, 'user');
  });

  app.post<{ Params: { id: string } }>('/api/jobs/:id/plan/changes', async (request) => {
    const { feedback } = parse(RequestPlanChangesBody, request.body);
    return store.requestPlanChanges(request.params.id, feedback, 'user');
  });
}
