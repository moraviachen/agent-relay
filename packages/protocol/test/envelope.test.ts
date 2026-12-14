import { describe, expect, it } from 'vitest';
import { Ack, parseEnvelope } from '../src/v2/index.js';

const ID = '01JF3Z8Q4W5X6Y7Z8A9B0C1D2E';

describe('v2 envelope', () => {
  it('accepts a well-formed message', () => {
    const result = parseEnvelope(JSON.stringify({ id: ID, type: 'heartbeat', payload: { leases: [] } }));
    expect(result).toEqual({ ok: true, message: { id: ID, type: 'heartbeat', payload: { leases: [] } } });
  });

  it('rejects bad JSON and bad ids without throwing', () => {
    expect(parseEnvelope('{nope')).toEqual({ ok: false, error: 'not JSON' });
    const bad = parseEnvelope(JSON.stringify({ id: 'abc', type: 'heartbeat', payload: {} }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain('id');
  });

  it('types acks', () => {
    expect(Ack.safeParse({ id: ID, type: 'ack', payload: { of: ID } }).success).toBe(true);
    expect(Ack.safeParse({ id: ID, type: 'ack', payload: {} }).success).toBe(false);
  });
});
