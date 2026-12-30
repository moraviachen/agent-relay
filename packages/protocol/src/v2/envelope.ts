/**
 * The envelope every relay <-> daemon message travels in.
 */
import { z } from 'zod';

/** Bumped when the relay and a daemon can no longer talk to each other. */
/** 2 adds `capabilities` and per-step agent choices; 3 adds chats. The relay still accepts 1. */
export const DAEMON_PROTOCOL_VERSION = 3;
/** The first protocol version whose daemons can answer chats. */
export const CHATS_SINCE_PROTOCOL = 3;
export const MIN_DAEMON_PROTOCOL_VERSION = 1;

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
  payload: z.object({
    /** Id of the message being acknowledged. */
    of: Ulid,
    /** false: the message was understood but refused for good (don't resend it). */
    ok: z.boolean().default(true),
    /** Why it was refused, e.g. "stale_attempt". */
    code: z.string().optional(),
    error: z.string().optional(),
  }),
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
