import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * One way of running Claude Code. Profiles share the same CLI and UI; they
 * differ in which model answers (Anthropic's Claude, or a local model served
 * by Ollama's Anthropic-compatible API) and in what the agent may do.
 */
export interface AgentProfile {
  /** Stable id stored with sessions. Don't rename once used. */
  id: string;
  label: string;
  description?: string;
  /** CLI to run. */
  command: string;
  /** Passed as --model, e.g. "gpt-oss:20b". Omit to use Claude Code's default. */
  model?: string;
  /** Claude Code permission mode: default | acceptEdits | plan | bypassPermissions */
  permissionMode: string;
  /** Tools the agent may never use, e.g. ["Bash"] for a sandboxed worker. */
  disallowedTools?: string[];
  /** Extra environment for this profile only, e.g. ANTHROPIC_BASE_URL. */
  env?: Record<string, string>;
  extraArgs?: string[];
  /** If set, check this Ollama server is up and has `model` pulled. */
  ollamaUrl?: string;
}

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

export function defaultAgents(claude?: { command?: string; permissionMode?: string; extraArgs?: string[] }): AgentProfile[] {
  return [
    {
      id: 'claude-code', // historical id; existing sessions reference it
      label: 'Claude',
      description: 'Claude Code with Anthropic models',
      command: claude?.command ?? 'claude',
      permissionMode: claude?.permissionMode ?? 'default',
      extraArgs: claude?.extraArgs ?? [],
    },
    {
      id: 'local',
      label: 'Local · gpt-oss:20b',
      description: 'Claude Code on a local Ollama model (free, slower)',
      command: claude?.command ?? 'claude',
      model: 'gpt-oss:20b',
      // Workers edit files freely inside the session folder but can't run shell commands.
      permissionMode: 'acceptEdits',
      disallowedTools: ['Bash', 'WebFetch', 'WebSearch'],
      env: {
        ANTHROPIC_BASE_URL: 'http://localhost:11434',
        ANTHROPIC_AUTH_TOKEN: 'ollama',
        ANTHROPIC_API_KEY: '',
      },
      ollamaUrl: 'http://localhost:11434',
    },
  ];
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
