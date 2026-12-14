/**
 * v2 wire protocol between the cloud relay and the Mac daemon.
 *
 * Every shape here is a zod schema, so both ends validate what they receive
 * and reject bad input at the edge. TypeScript types are inferred from the
 * schemas, never written twice. See the v2 plan for the full message list;
 * milestone 1 only defines the envelope every message travels in.
 */
import { z } from 'zod';

/** Bumped when the relay and a daemon can no longer talk to each other. */
export const DAEMON_PROTOCOL_VERSION = 1;

/** ULID: 26 Crockford base32 characters, sortable by creation time. */
export const Ulid = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'expected a ULID');

/**
 * Every message between the relay and a daemon. The receiver answers with an
 * `ack` once it has stored the effect; the sender resends unacked messages
 * after a reconnect, so every handler must be safe to run twice.
 */
export const Envelope = z.object({
  id: Ulid,
  type: z.string().min(1),
  payload: z.unknown(),
});
export type Envelope = z.infer<typeof Envelope>;

export const Ack = Envelope.extend({
  type: z.literal('ack'),
  payload: z.object({ of: Ulid }),
});
export type Ack = z.infer<typeof Ack>;

/** Parses one WebSocket frame. Never throws: bad JSON or a bad shape is an error result. */
export function parseEnvelope(raw: string): { ok: true; message: Envelope } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'not JSON' };
  }
  const result = Envelope.safeParse(json);
  return result.success
    ? { ok: true, message: result.data }
    : { ok: false, error: result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ') };
}
