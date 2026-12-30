import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultAgents, type AgentProfile } from '@relay/agents';
import type { Role } from '@relay/protocol/v2';
import { macKeychain, type Keychain } from './keychain.js';
import { DEFAULT_REVIEW_COMMANDS } from './policy.js';

/** What the daemon remembers after pairing, plus optional settings. Lives next to v1's config.json. */
export interface DaemonConfig {
  relayUrl: string;
  deviceId: string;
  /** PEM, readable only by you (0600). Absent when `keyStore` is "keychain". */
  privateKey?: string;
  /** "keychain": the private key is in the macOS Keychain, not in this file. */
  keyStore?: 'keychain';
  /** Folders jobs may run in. Default ~/Projects (deliberately not v1's list: the relay is on the internet). */
  allowedWorkdirs?: string[];
  /** Commands the reviewer may run (prefix match, no chaining). */
  reviewCommands?: string[];
  /** Which agent profile does which step (profile ids from v1's config.json). */
  roles?: { planner?: string; worker?: string; reviewer?: string };
  /** Longest one step may take, in minutes. Default 30. */
  stepTimeoutMinutes?: number;
  /**
   * Switch an agent off on this machine, whatever the relay asks:
   * { "local": { "enabled": false } }. The relay can't turn it back on.
   */
  agents?: Record<string, { enabled?: boolean }>;
}

export const relayHome = resolve(process.env.RELAY_HOME ?? join(homedir(), '.agent-relay'));
export const daemonConfigPath = join(relayHome, 'daemon.json');

export function loadDaemonConfig(path = daemonConfigPath): DaemonConfig | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as DaemonConfig;
}

/**
 * The identity from a new pairing or connect, keeping your own settings
 * (allowed folders, review commands, roles, timeouts) from the old file.
 */
export function withNewIdentity(identity: Identity, previous?: DaemonConfig): DaemonConfig {
  const { keyStore: _old, ...settings } = previous ?? ({} as DaemonConfig);
  return { ...settings, ...identity };
}

/** What a pairing or connect produces. */
export interface Identity {
  relayUrl: string;
  deviceId: string;
  privateKey: string;
}

/** The config with its private key in hand, wherever it's kept. */
export function withKey(config: DaemonConfig, keychain: Keychain = macKeychain()): DaemonConfig & { privateKey: string } {
  if (config.keyStore === 'keychain') return { ...config, privateKey: keychain.read(config.deviceId) };
  if (!config.privateKey) throw new Error(`No private key in ${daemonConfigPath}. Connect again: npm run daemon -- connect <relay-url>`);
  return config as DaemonConfig & { privateKey: string };
}

/**
 * Saves a new identity, keeping your settings. On a Mac the key goes to the
 * Keychain (unless `useKeychain` is false); if that fails, it stays in the
 * file and `warning` says why. A key the old identity kept in the Keychain is removed.
 */
export function storeIdentity(
  identity: Identity,
  previous: DaemonConfig | undefined,
  options: { useKeychain: boolean; keychain?: Keychain; path?: string },
): { config: DaemonConfig; warning?: string } {
  const keychain = options.keychain ?? macKeychain();
  let config = withNewIdentity(identity, previous);
  let warning: string | undefined;
  if (options.useKeychain && keychain.available()) {
    try {
      keychain.save(identity.deviceId, identity.privateKey);
      const { privateKey: _key, ...rest } = config;
      config = { ...rest, keyStore: 'keychain' };
    } catch (error) {
      warning = `Kept the key in daemon.json: ${(error as Error).message}`;
    }
  }
  saveDaemonConfig(config, options.path);
  if (previous?.keyStore === 'keychain' && previous.deviceId !== identity.deviceId) keychain.remove(previous.deviceId);
  return { config, ...(warning ? { warning } : {}) };
}

/** Moves the key from daemon.json into the Keychain (or back, with `toKeychain` false). */
export function moveKey(config: DaemonConfig, toKeychain: boolean, options: { keychain?: Keychain; path?: string } = {}): DaemonConfig {
  const keychain = options.keychain ?? macKeychain();
  if (toKeychain) {
    if (config.keyStore === 'keychain') return config;
    if (!keychain.available()) throw new Error('The Keychain is only available on macOS.');
    if (!config.privateKey) throw new Error('daemon.json has no key to move.');
    keychain.save(config.deviceId, config.privateKey);
    const { privateKey: _key, ...rest } = config;
    const next: DaemonConfig = { ...rest, keyStore: 'keychain' };
    saveDaemonConfig(next, options.path);
    return next;
  }
  if (config.keyStore !== 'keychain') return config;
  const privateKey = keychain.read(config.deviceId);
  const { keyStore: _store, ...rest } = config;
  const next: DaemonConfig = { ...rest, privateKey };
  saveDaemonConfig(next, options.path);
  keychain.remove(config.deviceId);
  return next;
}

export function saveDaemonConfig(config: DaemonConfig, path = daemonConfigPath): void {
  mkdirSync(resolve(path, '..'), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** v1's settings (read only; the daemon never writes v1's config). */
function readV1Config(): { agents?: AgentProfile[] } {
  const path = join(relayHome, 'config.json');
  if (!existsSync(path)) return {};
  try {
    const { agents } = JSON.parse(readFileSync(path, 'utf8')) as { agents?: AgentProfile[] };
    return { agents };
  } catch {
    return {};
  }
}

export interface ResolvedSettings {
  /** Defaults when the relay doesn't name an agent (older relays). */
  planner: AgentProfile;
  worker: AgentProfile;
  reviewer: AgentProfile;
  /** Every agent this machine knows, before role rules. */
  profiles: AgentProfile[];
  /** Agents switched off in daemon.json. */
  disabled: Set<string>;
  allowedWorkdirs: string[];
  reviewCommands: string[];
  stepTimeoutMs: number;
}

/**
 * Agent profiles for each step. Planning and review use Claude without file
 * edits; the worker is the local model as configured for v1 (edits, no shell).
 */
export function resolveSettings(config: DaemonConfig): ResolvedSettings {
  const v1 = readV1Config();
  const agents = v1.agents?.length ? v1.agents : defaultAgents();
  const find = (id: string) => {
    const profile = agents.find((agent) => agent.id === id);
    if (!profile) throw new Error(`No agent profile "${id}" (known: ${agents.map((a) => a.id).join(', ')})`);
    return profile;
  };
  return {
    planner: forRole('planner', find(config.roles?.planner ?? 'claude-code')),
    worker: forRole('implementer', find(config.roles?.worker ?? 'local')),
    reviewer: forRole('reviewer', find(config.roles?.reviewer ?? 'claude-code')),
    profiles: agents,
    disabled: new Set(Object.entries(config.agents ?? {}).filter(([, a]) => a.enabled === false).map(([id]) => id)),
    allowedWorkdirs: config.allowedWorkdirs ?? ['~/Projects'],
    reviewCommands: config.reviewCommands ?? DEFAULT_REVIEW_COMMANDS,
    stepTimeoutMs: (config.stepTimeoutMinutes ?? 30) * 60_000,
  };
}

const NO_EDITS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
// The implementer only edits files. Removing every other tool also shortens the
// instructions Claude Code sends, which matters on a local model's small context.
const IMPLEMENTER_REMOVES = ['Bash', 'BashOutput', 'KillShell', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'TodoWrite', 'NotebookEdit', 'ExitPlanMode', 'SlashCommand', 'Skill'];

/**
 * The same agent shaped for a role, whichever agent it is: planning and
 * reviewing get no edit tools; implementing gets file tools only. (The policy
 * in policy.ts still checks every tool request on top of this.)
 */
/**
 * A chat agent: no tools of any kind. Built-in tools are removed (--tools "" and
 * a "*" deny rule), MCP servers from your settings aren't loaded, and it asks
 * before anything (which the chat runner always refuses).
 */
export function forChat(profile: AgentProfile): AgentProfile {
  return {
    ...profile,
    permissionMode: 'default',
    disallowedTools: ['*'],
    extraArgs: [...(profile.extraArgs ?? []), '--tools', '', '--strict-mcp-config'],
  };
}

export function defaultChatRoot(home: string): string {
  return join(home, 'chats');
}

export function forRole(role: Role, profile: AgentProfile): AgentProfile {
  if (role === 'implementer') {
    return { ...profile, disallowedTools: [...new Set([...(profile.disallowedTools ?? []), ...IMPLEMENTER_REMOVES])] };
  }
  return { ...profile, permissionMode: 'default', disallowedTools: [...new Set([...(profile.disallowedTools ?? []), ...NO_EDITS])] };
}
