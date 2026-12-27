import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { StoreError } from '../store/RelayStore.js';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** Validates `value` with a zod schema, or answers 400 with what was wrong. */
export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message }));
  throw new HttpError(400, 'bad_request', issues.map((i) => `${i.path || '(body)'}: ${i.message}`).join('; '), issues);
}

const STORE_STATUS: Record<StoreError['code'], number> = {
  not_found: 404,
  conflict: 409,
  stale_attempt: 409,
  unauthorized: 401,
  invalid: 400,
};

/** Turns thrown errors into `{ error, message }` JSON with the right status. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.status(error.statusCode).send({ error: error.code, message: error.message, details: error.details });
    }
    if (error instanceof StoreError) {
      return reply.status(STORE_STATUS[error.code]).send({ error: error.code, message: error.message });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(status).send({ error: 'bad_request', message: (error as Error).message });
    }
    request.log.error(error);
    return reply.status(500).send({ error: 'internal', message: 'Something went wrong' });
  });
}
