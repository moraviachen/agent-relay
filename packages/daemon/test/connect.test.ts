import type { StartConnectView } from '@relay/protocol/v2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withNewIdentity } from '../src/config.js';
import { ConnectRefused, connectDevice } from '../src/connect.js';
import { ControlledRunner, startDaemon, startRelay, waitFor, type TestRelay } from './helpers.js';

describe('connect', () => {
  let relay: TestRelay;
  beforeEach(async () => {
    relay = await startRelay();
  });
  afterEach(() => relay.close());

  it('connects once you allow it, and the new identity can sign in', async () => {
    let shown: StartConnectView | undefined;
    const connecting = connectDevice(relay.url, { name: 'Test Mac', pollIntervalMs: 20, onCode: (started) => (shown = started) });
    const code = (await waitFor(() => shown, 'a code to show')).code;
    // You type (or open) the code on a signed-in screen and allow it.
    const request = relay.devices.lookupConnect(code);
    expect(request).toMatchObject({ name: 'Test Mac', status: 'pending' });
    relay.devices.approveConnect(request.id, 'me');

    const config = await connecting;
    expect(config).toMatchObject({ relayUrl: relay.url, deviceId: expect.any(String) });
    expect(config.privateKey).toContain('PRIVATE KEY');

    const daemon = startDaemon(config, new ControlledRunner());
    try {
      await waitFor(() => relay.hub.isOnline(config.deviceId), 'the daemon to sign in');
    } finally {
      daemon.stop();
    }
  });

  it('reports a denial', async () => {
    let shown: StartConnectView | undefined;
    const connecting = connectDevice(relay.url, { name: 'Test Mac', pollIntervalMs: 20, onCode: (started) => (shown = started) });
    const code = (await waitFor(() => shown, 'a code to show')).code;
    relay.devices.denyConnect(relay.devices.lookupConnect(code).id, 'me');
    await expect(connecting).rejects.toBeInstanceOf(ConnectRefused);
    await expect(connecting).rejects.toThrow(/denied/);
  });

  it('stops when you press Ctrl+C', async () => {
    const abort = new AbortController();
    const connecting = connectDevice(relay.url, { name: 'Test Mac', pollIntervalMs: 20, signal: abort.signal, onCode: () => abort.abort() });
    await expect(connecting).rejects.toThrow();
  });

  it("keeps your settings when the identity changes", () => {
    const previous = { relayUrl: 'http://old', deviceId: 'OLD', privateKey: 'old', allowedWorkdirs: ['/x'], reviewCommands: ['npm test'] };
    const next = withNewIdentity({ relayUrl: 'http://new', deviceId: 'NEW', privateKey: 'new' }, previous);
    expect(next).toEqual({ relayUrl: 'http://new', deviceId: 'NEW', privateKey: 'new', allowedWorkdirs: ['/x'], reviewCommands: ['npm test'] });
  });
});
