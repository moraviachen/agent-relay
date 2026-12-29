/**
 * Connecting a machine without typing a code into it: ask the relay, show the
 * code (and open the browser), then wait while you allow it on a signed-in
 * screen. The key pair is made here; only the public key is sent, and every
 * poll is signed with the private key, so only this machine can collect the
 * answer.
 */
import { arch as cpuArch, platform } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { CONNECT_SIGNATURE_PREFIX, type PollConnectView, type StartConnectView } from '@relay/protocol/v2';
import type { DaemonConfig } from './config.js';
import { generateDeviceKey, signMessage } from './keys.js';

export interface ConnectOptions {
  name: string;
  /** Called once the relay has answered with a code to show. */
  onCode: (started: StartConnectView) => void;
  signal?: AbortSignal;
  /** Tests shorten it; otherwise the relay's suggestion. */
  pollIntervalMs?: number;
  fetch?: typeof fetch;
}

export class ConnectRefused extends Error {}

export async function connectDevice(relayUrl: string, options: ConnectOptions): Promise<DaemonConfig> {
  const base = relayUrl.replace(/\/+$/, '');
  const http = options.fetch ?? fetch;
  const key = generateDeviceKey();

  const response = await http(`${base}/api/devices/connect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: options.name, publicKey: key.publicKey, os: osName(), arch: cpuArch() }),
    signal: options.signal,
  });
  const started = (await response.json().catch(() => ({}))) as StartConnectView & { message?: string };
  if (!response.ok || !started.requestId) {
    throw new Error(`The relay didn't accept the request (${response.status}): ${started.message ?? response.statusText}`);
  }
  options.onCode(started);

  const interval = options.pollIntervalMs ?? started.pollIntervalMs ?? 3000;
  let failures = 0;
  while (Date.now() < started.expiresAt + 5000) {
    await sleep(interval, undefined, { signal: options.signal });
    const timestamp = Date.now();
    const signature = signMessage(key.privateKey, `${CONNECT_SIGNATURE_PREFIX}${started.requestId}:${timestamp}`);
    let answer: PollConnectView & { message?: string };
    try {
      const poll = await http(`${base}/api/devices/connect/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: started.requestId, timestamp, signature }),
        signal: options.signal,
      });
      answer = (await poll.json()) as typeof answer;
      if (poll.status === 401) throw new ConnectRefused(answer.message ?? 'The relay refused this machine.');
      if (!poll.ok) throw new Error(answer.message ?? `HTTP ${poll.status}`);
    } catch (error) {
      if (error instanceof ConnectRefused || options.signal?.aborted) throw error;
      // A dropped connection or a busy relay: keep waiting, but not forever.
      if (++failures >= 10) throw new Error(`Lost the relay while waiting: ${(error as Error).message}`);
      continue;
    }
    failures = 0;
    if (answer.status === 'approved') return { relayUrl: base, deviceId: answer.deviceId, privateKey: key.privateKey };
    if (answer.status === 'denied') throw new ConnectRefused('The request was denied.');
    if (answer.status === 'expired') break;
  }
  throw new ConnectRefused('Nobody allowed it within 10 minutes. Run connect again.');
}

/** "macOS", "Windows" or "Linux": shown when you're asked to allow the machine. */
export function osName(): string {
  const p = platform();
  return p === 'darwin' ? 'macOS' : p === 'win32' ? 'Windows' : p === 'linux' ? 'Linux' : p;
}
