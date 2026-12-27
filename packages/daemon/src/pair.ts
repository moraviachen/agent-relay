import type { DaemonConfig } from './config.js';
import { generateDeviceKey } from './keys.js';

/**
 * Trades a one-time pairing code (made in the web app or with the API) for a
 * device id. Generates the key pair here; only the public key is sent.
 */
export async function pairDevice(relayUrl: string, code: string, name: string): Promise<DaemonConfig> {
  const base = relayUrl.replace(/\/+$/, '');
  const key = generateDeviceKey();
  const response = await fetch(`${base}/api/devices/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name, publicKey: key.publicKey }),
  });
  const body = (await response.json().catch(() => ({}))) as { deviceId?: string; message?: string };
  if (!response.ok || !body.deviceId) {
    throw new Error(`Pairing failed (${response.status}): ${body.message ?? response.statusText}`);
  }
  return { relayUrl: base, deviceId: body.deviceId, privateKey: key.privateKey };
}
