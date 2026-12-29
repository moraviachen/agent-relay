/**
 * What agents this machine has, as reported to the relay, and which profile
 * runs a step the relay assigned to a given agent and model.
 */
import { spawnSync } from 'node:child_process';
import { arch as cpuArch } from 'node:os';
import { checkOllamaModel, resolveCommand, type AgentProfile } from '@relay/agents';
import type { AgentCapability, AgentChoice, Capabilities, Role } from '@relay/protocol/v2';
import { forRole, type ResolvedSettings } from './config.js';
import { osName } from './connect.js';

/** Model aliases Claude Code accepts with --model (its default when none is picked). */
export const CLAUDE_MODELS = ['opus', 'sonnet', 'haiku'];

export function isLocal(profile: AgentProfile): boolean {
  return Boolean(profile.ollamaUrl || /localhost|127\.0\.0\.1/.test(profile.env?.ANTHROPIC_BASE_URL ?? ''));
}

export async function detectCapabilities(settings: Pick<ResolvedSettings, 'profiles' | 'disabled'>): Promise<Capabilities> {
  const agents = await Promise.all(settings.profiles.map((profile) => detectAgent(profile, settings.disabled.has(profile.id))));
  return { os: osName(), arch: cpuArch(), agents };
}

async function detectAgent(profile: AgentProfile, disabled: boolean): Promise<AgentCapability> {
  const base = { id: profile.id, label: profile.label, disabled };
  const command = resolveCommand(profile.command);
  if (!command) return { ...base, local: isLocal(profile), available: false, reason: `${profile.command} isn't installed`, models: [] };
  const version = versionOf(command);
  if (isLocal(profile) && profile.ollamaUrl) {
    const model = profile.model ?? '';
    const check = await checkOllamaModel(profile.ollamaUrl, model);
    return {
      ...base,
      local: true,
      available: check.available,
      ...(check.reason ? { reason: check.reason } : {}),
      ...(version ? { version } : {}),
      models: await ollamaModels(profile.ollamaUrl, model),
      ...(model ? { defaultModel: model } : {}),
    };
  }
  return {
    ...base,
    local: isLocal(profile),
    available: true,
    ...(version ? { version } : {}),
    models: profile.model ? [profile.model, ...CLAUDE_MODELS.filter((m) => m !== profile.model)] : CLAUDE_MODELS,
    ...(profile.model ? { defaultModel: profile.model } : {}),
  };
}

function versionOf(command: string): string | undefined {
  try {
    const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 5000 });
    return result.status === 0 ? result.stdout.trim().split('\n')[0]?.slice(0, 100) : undefined;
  } catch {
    return undefined;
  }
}

/** Models pulled in Ollama, the configured one first. */
async function ollamaModels(baseUrl: string, preferred: string): Promise<string[]> {
  try {
    const response = await fetch(new URL('/api/tags', baseUrl), { signal: AbortSignal.timeout(2000) });
    const body = (await response.json()) as { models?: Array<{ name?: string }> };
    const names = (body.models ?? []).map((m) => m.name).filter((n): n is string => Boolean(n));
    return [...new Set([preferred, ...names].filter(Boolean))].slice(0, 50);
  } catch {
    return preferred ? [preferred] : [];
  }
}

/**
 * The profile that runs a step: the agent the relay named (or this machine's
 * default for the role), shaped for the role, with the model picked.
 */
export function profileFor(
  settings: Pick<ResolvedSettings, 'planner' | 'worker' | 'reviewer' | 'profiles' | 'disabled'>,
  role: Role,
  choice?: AgentChoice,
): AgentProfile {
  if (!choice) return role === 'planner' ? settings.planner : role === 'implementer' ? settings.worker : settings.reviewer;
  if (settings.disabled.has(choice.agent)) throw new Error(`${choice.agent} is switched off in this machine's daemon.json`);
  const profile = settings.profiles.find((p) => p.id === choice.agent);
  if (!profile) throw new Error(`This machine has no agent "${choice.agent}" (it has: ${settings.profiles.map((p) => p.id).join(', ')})`);
  return forRole(role, choice.model ? { ...profile, model: choice.model } : profile);
}
