import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultAgents, type AgentProfile } from '@relay/agents';
import { DEFAULT_REVIEW_COMMANDS } from './policy.js';

/** What the daemon remembers after pairing, plus optional settings. Lives next to v1's config.json. */
export interface DaemonConfig {
  relayUrl: string;
  deviceId: string;
  /** PEM. Readable only by you (0600). Milestone 5 moves it to the macOS Keychain. */
  privateKey: string;
  /** Folders jobs may run in. Default ~/Projects (deliberately not v1's list: the relay is on the internet). */
  allowedWorkdirs?: string[];
  /** Commands the reviewer may run (prefix match, no chaining). */
  reviewCommands?: string[];
  /** Which agent profile does which step (profile ids from v1's config.json). */
  roles?: { planner?: string; worker?: string; reviewer?: string };
  /** Longest one step may take, in minutes. Default 30. */
  stepTimeoutMinutes?: number;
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
export function withNewIdentity(identity: Pick<DaemonConfig, 'relayUrl' | 'deviceId' | 'privateKey'>, previous?: DaemonConfig): DaemonConfig {
  return { ...previous, ...identity };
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
  planner: AgentProfile;
  worker: AgentProfile;
  reviewer: AgentProfile;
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
  const noEdits = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
  const readOnly = (profile: AgentProfile): AgentProfile => ({
    ...profile,
    permissionMode: 'default',
    disallowedTools: [...new Set([...(profile.disallowedTools ?? []), ...noEdits])],
  });
  // The worker only edits files. Removing every other tool shortens the
  // instructions Claude Code sends, which matters on a local model's small context.
  const worker = find(config.roles?.worker ?? 'local');
  const workerOnly = ['Bash', 'BashOutput', 'KillShell', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'TodoWrite', 'NotebookEdit', 'ExitPlanMode', 'SlashCommand', 'Skill'];
  return {
    planner: readOnly(find(config.roles?.planner ?? 'claude-code')),
    worker: { ...worker, disallowedTools: [...new Set([...(worker.disallowedTools ?? []), ...workerOnly])] },
    reviewer: readOnly(find(config.roles?.reviewer ?? 'claude-code')),
    allowedWorkdirs: config.allowedWorkdirs ?? ['~/Projects'],
    reviewCommands: config.reviewCommands ?? DEFAULT_REVIEW_COMMANDS,
    stepTimeoutMs: (config.stepTimeoutMinutes ?? 30) * 60_000,
  };
}
