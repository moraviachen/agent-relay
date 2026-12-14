import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultAgents, type AgentProfile } from '@relay/agents';

export { defaultAgents, type AgentProfile };

export interface RelayConfig {
  /** Interface to bind. Keep 127.0.0.1 and expose it with `tailscale serve`. */
  host: string;
  port: number;
  /** Bearer token every client must send. Rotate with `npm run pair -- --rotate`. */
  token: string;
  defaultWorkdir: string;
  /** Sessions may only run inside these folders. */
  allowedWorkdirs: string[];
  agents: AgentProfile[];
  delegation: {
    /** Profile whose sessions may delegate (the orchestrator). */
    orchestrator: string;
    /** Profile that does delegated work (the worker). */
    worker: string;
    /** Longest a single tool call waits for the worker before reporting "still running". */
    waitSeconds: number;
  };
}

export const relayHome = resolve(process.env.RELAY_HOME ?? join(homedir(), '.agent-relay'));
export const configPath = join(relayHome, 'config.json');
export const sessionsDir = join(relayHome, 'sessions');

export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

function defaults(): RelayConfig {
  return {
    host: '127.0.0.1',
    port: 8765,
    token: generateToken(),
    defaultWorkdir: homedir(),
    allowedWorkdirs: [homedir()],
    agents: defaultAgents(),
    delegation: { orchestrator: 'claude-code', worker: 'local', waitSeconds: 45 },
  };
}

export function saveConfig(config: RelayConfig): void {
  mkdirSync(relayHome, { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  chmodSync(configPath, 0o600);
}

type StoredConfig = Partial<RelayConfig> & {
  /** v0.1 format: a single Claude Code setup. Migrated into `agents`. */
  claude?: { command?: string; permissionMode?: string; extraArgs?: string[] };
};

export function loadConfig(): RelayConfig {
  let stored: StoredConfig = {};
  if (existsSync(configPath)) {
    stored = JSON.parse(readFileSync(configPath, 'utf8')) as StoredConfig;
  }
  const base = defaults();
  const { claude: legacyClaude, ...rest } = stored;
  const config: RelayConfig = {
    ...base,
    ...rest,
    agents: stored.agents ?? defaultAgents(legacyClaude),
    delegation: { ...base.delegation, ...stored.delegation },
  };
  // Write back so new defaults (and a first-run token) are persisted.
  if (!existsSync(configPath) || JSON.stringify(stored) !== JSON.stringify(config)) {
    saveConfig(config);
  }
  // Environment overrides are not persisted.
  if (process.env.RELAY_PORT) config.port = Number(process.env.RELAY_PORT);
  if (process.env.RELAY_HOST) config.host = process.env.RELAY_HOST;
  if (process.env.RELAY_TOKEN) config.token = process.env.RELAY_TOKEN;
  return config;
}
