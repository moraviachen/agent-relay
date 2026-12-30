/** Chat helpers the screens share. */
import type { AgentCapability, AgentChoice, ChatMessageView, ChatView, DeviceView } from '@relay/protocol/v2';
import { describeChoice } from './agents';

/** Agents you can chat with on a machine: reported, available, not switched off, and the local one only if allowed. */
export function chatAgents(device: DeviceView | undefined): AgentCapability[] {
  if (!device?.agents) return [];
  return device.agents.filter((a) => a.available && !a.disabled && (device.settings.localEnabled || !a.local));
}

/** What a new chat starts with: what you used last on that machine, else its planner (usually Claude). */
export function defaultChatAgent(device: DeviceView | undefined, last?: AgentChoice): AgentChoice | undefined {
  const agents = chatAgents(device);
  if (last && agents.some((a) => a.id === last.agent)) return last;
  const planner = device?.settings.roles.planner;
  if (planner && agents.some((a) => a.id === planner.agent)) return { agent: planner.agent };
  return agents[0] ? { agent: agents[0].id } : undefined;
}

/** "Claude Code · sonnet on MacBook Air" */
export function chatSubtitle(chat: ChatView, devices: DeviceView[]): string {
  const device = devices.find((d) => d.id === chat.deviceId);
  const who = describeChoice({ agent: chat.agent, model: chat.model }, device?.agents);
  return device ? `${who} on ${device.name}` : `${who} (machine removed)`;
}

/** What to show for a reply that isn't finished. */
export function pendingLabel(message: ChatMessageView, device: DeviceView | undefined): string | undefined {
  if (message.role !== 'assistant') return undefined;
  if (message.state === 'queued') {
    if (!device) return 'Its machine was removed, so nothing can answer.';
    if (device.pausedAt) return `Waiting: ${device.name} is disconnected from the app.`;
    if (!device.online) return `Waiting for ${device.name} to come online…`;
    return 'Sending…';
  }
  if (message.state === 'running' && !message.text) return 'Thinking…';
  return undefined;
}

const LAST_AGENT_KEY = 'relay.v2.chatAgent';

/** The agent you last started a chat with, per machine (this browser only). */
export const lastChatAgent = {
  load(deviceId: string): AgentChoice | undefined {
    try {
      const all = JSON.parse(localStorage.getItem(LAST_AGENT_KEY) ?? '{}') as Record<string, AgentChoice>;
      return all[deviceId];
    } catch {
      return undefined;
    }
  },
  save(deviceId: string, choice: AgentChoice): void {
    try {
      const all = JSON.parse(localStorage.getItem(LAST_AGENT_KEY) ?? '{}') as Record<string, AgentChoice>;
      localStorage.setItem(LAST_AGENT_KEY, JSON.stringify({ ...all, [deviceId]: choice }));
    } catch {
      // Private mode: nothing to remember.
    }
  },
};
