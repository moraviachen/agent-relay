/**
 * Which coding agent does which part of a job. A machine reports the agents
 * it has (`Capabilities`); you pick one per role (`RoleChoices`), per machine
 * and optionally per job; each assigned step names the agent and model to use.
 * What an agent may do is still decided on the machine, whichever it is.
 */
import { z } from 'zod';

/** Agent ids: "claude-code", "local", later "codex", "antigravity". */
export const AgentId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

export const AgentChoice = z.object({
  agent: AgentId,
  /** Model for that agent; omitted = the agent's own default. */
  model: z.string().trim().min(1).max(100).optional(),
});
export type AgentChoice = z.infer<typeof AgentChoice>;

export const ROLES = ['planner', 'implementer', 'reviewer'] as const;
export type Role = (typeof ROLES)[number];

export const RoleChoices = z.object({ planner: AgentChoice, implementer: AgentChoice, reviewer: AgentChoice });
export type RoleChoices = z.infer<typeof RoleChoices>;

/** One agent as a machine sees it. */
export const AgentCapability = z.object({
  id: AgentId,
  label: z.string().max(100),
  /** Runs on the machine itself (no plan or API spend). */
  local: z.boolean(),
  /** Installed and reachable right now. */
  available: z.boolean(),
  /** Why it isn't available, e.g. "Ollama is not running". */
  reason: z.string().max(300).optional(),
  version: z.string().max(100).optional(),
  /** Models you can pick for it. */
  models: z.array(z.string().max(100)).max(50).default([]),
  defaultModel: z.string().max(100).optional(),
  /** Switched off in this machine's own daemon.json: the relay can't turn it back on. */
  disabled: z.boolean().default(false),
});
export type AgentCapability = z.infer<typeof AgentCapability>;

export const Capabilities = z.object({
  os: z.string().max(40),
  arch: z.string().max(40),
  agents: z.array(AgentCapability).max(20),
});
export type Capabilities = z.infer<typeof Capabilities>;

/** Which role does each kind of step. */
export const ROLE_FOR_STEP = { plan: 'planner', implement: 'implementer', review: 'reviewer' } as const satisfies Record<
  'plan' | 'implement' | 'review',
  Role
>;

/** Can this machine run that choice? A reason if not, for an error people can act on. */
export function whyNot(choice: AgentChoice, capabilities: Capabilities | null, localEnabled = true): string | undefined {
  if (!capabilities) return undefined; // not reported yet: the machine checks when the step runs
  const agent = capabilities.agents.find((a) => a.id === choice.agent);
  if (!agent) return `this machine has no agent "${choice.agent}"`;
  if (agent.disabled) return `${agent.label} is switched off in the machine's daemon.json`;
  if (agent.local && !localEnabled) return 'the local model is switched off for this machine';
  return undefined;
}

// --- Per-machine settings ------------------------------------------------------

export const MachineSettingsBody = z.object({
  roles: RoleChoices,
  /** Off: the local model isn't offered, and any role set to it uses Claude Code. */
  localEnabled: z.boolean(),
});
export type MachineSettingsBody = z.infer<typeof MachineSettingsBody>;

export interface MachineSettingsView {
  roles: RoleChoices;
  localEnabled: boolean;
  /** false: these are the defaults, nothing saved yet. */
  saved: boolean;
}

export interface MachineAgentsView {
  os: string | null;
  arch: string | null;
  /** null until the machine reports (daemons before protocol 2 never do). */
  agents: AgentCapability[] | null;
  reportedAt: number | null;
  settings: MachineSettingsView;
}
