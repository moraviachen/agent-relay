import type { BackendInfo } from '@relay/protocol';
import type { RelayConfig } from '../config.js';
import { ClaudeCodeBackend } from './claude/ClaudeCodeBackend.js';
import { MockBackend } from './mock/MockBackend.js';
import type { AgentBackend } from './types.js';

export interface DelegationPair {
  orchestrator: string;
  worker: string;
}

/**
 * The agents this server can run: one per profile in config.json, plus the mock.
 * To add a different CLI (Codex, Copilot), implement `AgentBackend` in its own
 * folder and register it here.
 */
export class BackendRegistry {
  private readonly backends = new Map<string, AgentBackend>();

  constructor(
    backends: AgentBackend[],
    readonly delegation?: DelegationPair,
  ) {
    for (const backend of backends) this.backends.set(backend.id, backend);
  }

  static fromConfig(config: RelayConfig): BackendRegistry {
    return new BackendRegistry(
      [...config.agents.map((profile) => new ClaudeCodeBackend(profile)), new MockBackend()],
      config.delegation,
    );
  }

  get(id: string): AgentBackend | undefined {
    return this.backends.get(id);
  }

  /** The worker backend id for sessions of `backendId`, if delegation is configured for it. */
  workerFor(backendId: string): AgentBackend | undefined {
    if (this.delegation?.orchestrator !== backendId) return undefined;
    const orchestrator = this.backends.get(backendId);
    const worker = this.backends.get(this.delegation.worker);
    return orchestrator?.supportsDelegation && worker && worker.id !== backendId ? worker : undefined;
  }

  async list(): Promise<BackendInfo[]> {
    const backends = [...this.backends.values()];
    const availability = new Map(
      await Promise.all(backends.map(async (b) => [b.id, await b.checkAvailability()] as const)),
    );
    return backends.map((backend) => {
      const { available, reason } = availability.get(backend.id)!;
      const worker = this.workerFor(backend.id);
      return {
        id: backend.id,
        label: backend.label,
        description: backend.description,
        available,
        unavailableReason: reason,
        isLocal: backend.isLocal,
        delegationWorker: worker
          ? { id: worker.id, label: worker.label, available: availability.get(worker.id)?.available ?? false }
          : undefined,
      };
    });
  }
}
