import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** What the daemon remembers after pairing. Lives next to v1's config.json. */
export interface DaemonConfig {
  relayUrl: string;
  deviceId: string;
  /** PEM. Readable only by you (0600). Milestone 5 moves it to the macOS Keychain. */
  privateKey: string;
}

export const relayHome = resolve(process.env.RELAY_HOME ?? join(homedir(), '.agent-relay'));
export const daemonConfigPath = join(relayHome, 'daemon.json');

export function loadDaemonConfig(path = daemonConfigPath): DaemonConfig | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as DaemonConfig;
}

export function saveDaemonConfig(config: DaemonConfig, path = daemonConfigPath): void {
  mkdirSync(resolve(path, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}
