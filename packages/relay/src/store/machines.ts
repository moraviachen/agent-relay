/**
 * Machines' agents and role settings, shared by the device and job stores.
 * Defaults keep today's behaviour: Claude Code plans and reviews, the local
 * model implements when the machine has one.
 */
import {
  Capabilities,
  RoleChoices,
  ROLES,
  whyNot,
  type AgentChoice,
  type MachineAgentsView,
  type MachineSettingsBody,
  type MachineSettingsView,
} from '@relay/protocol/v2';
import type { Db } from '../db/database.js';
import { StoreError } from './RelayStore.js';

const CLAUDE = 'claude-code';
const LOCAL = 'local';

interface MachineRow {
  os: string | null;
  arch: string | null;
  capabilities: string | null;
  capabilities_at: number | null;
  roles: string | null;
  local_enabled: number | null;
}

export function defaultRoles(capabilities: Capabilities | null, localEnabled = true): RoleChoices {
  const claude: AgentChoice = { agent: capabilities?.agents.find((a) => !a.local && !a.disabled && a.available)?.id ?? CLAUDE };
  let implementer = claude;
  if (localEnabled) {
    if (!capabilities) implementer = { agent: LOCAL };
    else {
      const local = capabilities.agents.find((a) => a.local && a.available && !a.disabled);
      if (local) implementer = { agent: local.id };
    }
  }
  return { planner: claude, implementer, reviewer: claude };
}

export function machineAgents(db: Db, deviceId: string): MachineAgentsView {
  const row = db
    .prepare(
      `SELECT d.os, d.arch, d.capabilities, d.capabilities_at, m.roles, m.local_enabled
         FROM devices d LEFT JOIN machine_settings m ON m.device_id = d.id WHERE d.id = ?`,
    )
    .get(deviceId) as MachineRow | undefined;
  if (!row) throw new StoreError('not_found', `no device ${deviceId}`);
  const capabilities = parseCapabilities(row.capabilities);
  return {
    os: row.os,
    arch: row.arch,
    agents: capabilities?.agents ?? null,
    reportedAt: row.capabilities_at,
    settings: settingsFor(row, capabilities),
  };
}

export function saveCapabilities(db: Db, deviceId: string, capabilities: Capabilities, now: number): void {
  db.prepare('UPDATE devices SET os = ?, arch = ?, capabilities = ?, capabilities_at = ? WHERE id = ?').run(
    capabilities.os,
    capabilities.arch,
    JSON.stringify(capabilities),
    now,
    deviceId,
  );
}

/** Saves a machine's role choices, refusing agents it doesn't have or has switched off. */
export function saveSettings(db: Db, deviceId: string, body: MachineSettingsBody, now: number): MachineSettingsView {
  const capabilities = capabilitiesOf(db, deviceId);
  for (const role of ROLES) {
    const problem = whyNot(body.roles[role], capabilities, body.localEnabled);
    if (problem) throw new StoreError('invalid', `${roleName(role)}: ${problem}`);
  }
  db.prepare(
    `INSERT INTO machine_settings (device_id, roles, local_enabled, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (device_id) DO UPDATE SET roles = excluded.roles, local_enabled = excluded.local_enabled, updated_at = excluded.updated_at`,
  ).run(deviceId, JSON.stringify(body.roles), body.localEnabled ? 1 : 0, now);
  return machineAgents(db, deviceId).settings;
}

/**
 * The agents a new job uses: the per-job choices, else the machine's settings,
 * else the defaults. The machine is the project's, or the only one you have.
 * null when there's nothing to go on (the machine hasn't said what it has, no
 * settings, no choices): then the machine uses its own defaults, as before.
 */
export function resolveJobAgents(db: Db, projectDeviceId: string | null, override?: Partial<RoleChoices>): RoleChoices | null {
  const deviceId = projectDeviceId ?? soleDevice(db);
  const machine = deviceId ? machineAgents(db, deviceId) : undefined;
  const capabilities = deviceId ? capabilitiesOf(db, deviceId) : null;
  const hasOverride = Boolean(override && Object.keys(override).length);
  if (!capabilities && !machine?.settings.saved && !hasOverride) return null;
  const base = machine?.settings.roles ?? defaultRoles(null);
  const roles: RoleChoices = { ...base, ...override };
  for (const role of ROLES) {
    const problem = whyNot(roles[role], capabilities, machine?.settings.localEnabled ?? true);
    if (problem) throw new StoreError('invalid', `${roleName(role)}: ${problem}`);
  }
  return roles;
}

function settingsFor(row: MachineRow, capabilities: Capabilities | null): MachineSettingsView {
  const localEnabled = row.local_enabled === null ? true : row.local_enabled === 1;
  const saved = row.roles ? RoleChoices.safeParse(JSON.parse(row.roles)) : undefined;
  let roles = saved?.success ? saved.data : defaultRoles(capabilities, localEnabled);
  // An agent the machine switched off (or the local model, when off) falls back to the defaults for that role.
  const fallback = defaultRoles(capabilities, localEnabled);
  for (const role of ROLES) {
    if (whyNot(roles[role], capabilities, localEnabled)) roles = { ...roles, [role]: fallback[role] };
  }
  return { roles, localEnabled, saved: Boolean(saved?.success) };
}

function capabilitiesOf(db: Db, deviceId: string): Capabilities | null {
  const row = db.prepare('SELECT capabilities FROM devices WHERE id = ?').get(deviceId) as { capabilities: string | null } | undefined;
  return parseCapabilities(row?.capabilities ?? null);
}

function parseCapabilities(json: string | null): Capabilities | null {
  if (!json) return null;
  const parsed = Capabilities.safeParse(JSON.parse(json));
  return parsed.success ? parsed.data : null;
}

function soleDevice(db: Db): string | undefined {
  const rows = db.prepare('SELECT id FROM devices WHERE revoked_at IS NULL LIMIT 2').all() as Array<{ id: string }>;
  return rows.length === 1 ? rows[0]!.id : undefined;
}

function roleName(role: (typeof ROLES)[number]): string {
  return { planner: 'Planner', implementer: 'Implementer', reviewer: 'Reviewer' }[role];
}
