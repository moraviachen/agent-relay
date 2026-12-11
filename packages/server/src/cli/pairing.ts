import { execFile } from 'node:child_process';
import type { RelayConfig } from '../config.js';

const TAILSCALE_CANDIDATES = ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

/** This Mac's MagicDNS name (e.g. "my-mac.tail1234.ts.net"), if Tailscale is running. */
export async function tailnetHostname(): Promise<string | undefined> {
  for (const bin of TAILSCALE_CANDIDATES) {
    const output = await new Promise<string | undefined>((resolve) => {
      execFile(bin, ['status', '--json'], { timeout: 3000 }, (error, stdout) =>
        resolve(error ? undefined : stdout),
      );
    });
    if (!output) continue;
    try {
      const status = JSON.parse(output) as { Self?: { DNSName?: string } };
      const name = status.Self?.DNSName?.replace(/\.$/, '');
      if (name) return name;
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

/**
 * Pairing links carry the token in the URL *fragment* (#token=...), which
 * browsers never send to the server or log. The web app reads and stores it.
 */
export async function pairingUrls(config: RelayConfig, override?: string) {
  const fragment = `#token=${encodeURIComponent(config.token)}`;
  const local = `http://127.0.0.1:${config.port}/${fragment}`;
  if (override) return { local, tailnet: `${override.replace(/\/$/, '')}/${fragment}` };
  const host = await tailnetHostname();
  // `tailscale serve --bg <port>` publishes the loopback port as https://<host>/
  return { local, tailnet: host ? `https://${host}/${fragment}` : undefined };
}
