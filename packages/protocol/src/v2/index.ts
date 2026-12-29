/**
 * v2 wire protocol between the cloud relay, the Mac daemon and web clients.
 *
 * Every shape here is a zod schema, so each end validates what it receives
 * and rejects bad input at the edge. TypeScript types are inferred from the
 * schemas, never written twice.
 */
export * from './envelope.js';
export * from './steps.js';
export * from './api.js';
export * from './daemon.js';
export * from './ulid.js';
export * from './agents.js';
