import { DAEMON_PROTOCOL_VERSION } from '@relay/protocol/v2';
import { describe, expect, it } from 'vitest';
import { buildRelay } from '../src/app.js';

describe('relay', () => {
  it('answers the health check', async () => {
    const app = buildRelay();
    const response = await app.inject({ method: 'GET', url: '/healthz' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, daemonProtocol: DAEMON_PROTOCOL_VERSION });
    await app.close();
  });
});
