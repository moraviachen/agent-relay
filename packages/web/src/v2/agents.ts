/** Agent names and choices as the app shows them. */
import type { AgentCapability, AgentChoice, DeviceView, ProjectView, Role, RoleChoices } from '@relay/protocol/v2';

const NAMES: Record<string, string> = { 'claude-code': 'Claude Code', local: 'Local model', codex: 'Codex', antigravity: 'Antigravity' };

export const ROLE_LABEL: Record<Role, string> = { planner: 'Plans', implementer: 'Implements', reviewer: 'Reviews' };

export function agentName(id: string, agents?: AgentCapability[] | null): string {
  return agents?.find((a) => a.id === id)?.label ?? NAMES[id] ?? id;
}

/** "Claude Code · opus", or just the name for the agent's default model. */
export function describeChoice(choice: AgentChoice | { agent: string | null; model: string | null }, agents?: AgentCapability[] | null): string {
  if (!choice.agent) return '';
  return choice.model && choice.model !== 'default' ? `${agentName(choice.agent, agents)} · ${choice.model}` : agentName(choice.agent, agents);
}

/** Agents a role can be given on this machine: reported, not switched off, and the local one only if allowed. */
export function choosableAgents(device: DeviceView, localEnabled: boolean): AgentCapability[] {
  return (device.agents ?? []).filter((a) => !a.disabled && (localEnabled || !a.local));
}

/** The machine a project's jobs run on: its own, or the only one you have. */
export function machineFor(project: ProjectView | undefined, devices: DeviceView[]): DeviceView | undefined {
  const active = devices.filter((d) => !d.revokedAt);
  if (project?.deviceId) return active.find((d) => d.id === project.deviceId);
  return active.length === 1 ? active[0] : undefined;
}

export function sameChoice(a: AgentChoice, b: AgentChoice): boolean {
  return a.agent === b.agent && (a.model ?? '') === (b.model ?? '');
}

export function changedRoles(base: RoleChoices, edited: RoleChoices): Partial<RoleChoices> {
  const out: Partial<RoleChoices> = {};
  for (const role of ['planner', 'implementer', 'reviewer'] as const) if (!sameChoice(base[role], edited[role])) out[role] = edited[role];
  return out;
}

export function sameRoles(a: RoleChoices, b: RoleChoices): boolean {
  return sameChoice(a.planner, b.planner) && sameChoice(a.implementer, b.implementer) && sameChoice(a.reviewer, b.reviewer);
}

/** What a role falls back to when the local model is turned off: the first available non-local agent. */
export function defaultImplementer(device: DeviceView): AgentChoice {
  const agent = (device.agents ?? []).find((a) => !a.local && a.available && !a.disabled);
  return { agent: agent?.id ?? 'claude-code' };
}
