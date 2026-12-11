import { randomUUID } from 'node:crypto';
import type { ApprovalDecision } from '@relay/protocol';
import type { AgentBackend, AgentProcess, BackendEvent } from '../types.js';

/**
 * A fake agent for developing the UI without spending tokens.
 * Every instruction streams a reply; instructions containing "run" also ask
 * for approval to run a shell command first.
 */
export class MockBackend implements AgentBackend {
  readonly id = 'mock';
  readonly label = 'Mock agent';
  readonly description = 'Simulated agent for testing the UI (no AI calls)';
  readonly isLocal = true;
  readonly supportsDelegation = false;

  async checkAvailability() {
    return { available: true };
  }

  start(_options: unknown, emit: (event: BackendEvent) => void): AgentProcess {
    return new MockProcess(emit);
  }
}

class MockProcess implements AgentProcess {
  private timers = new Set<NodeJS.Timeout>();
  private pending: { requestId: string; continueWith: (allowed: boolean) => void } | undefined;

  constructor(private readonly emit: (event: BackendEvent) => void) {
    this.later(50, () => emit({ type: 'ready', resumeId: `mock-${randomUUID()}` }));
  }

  send(text: string): void {
    this.emit({ type: 'turn.started' });
    if (/\b(write|create)\b/i.test(text)) {
      const toolUseId = randomUUID();
      const input = { file_path: 'notes.md', content: '# Notes\n\nWritten by the mock agent.\n' };
      this.later(300, () => this.emit({ type: 'tool.started', toolUseId, toolName: 'Write', input }));
      this.later(500, () => this.emit({ type: 'tool.finished', toolUseId, ok: true, output: 'File created' }));
      this.streamReply('Created `notes.md` with a heading and one line. I was unsure about the title.', 600);
      return;
    }
    if (/\brun\b/i.test(text)) {
      const requestId = randomUUID();
      const toolUseId = randomUUID();
      const input = { command: 'npm test', description: 'Run the test suite' };
      this.later(400, () => this.emit({ type: 'tool.started', toolUseId, toolName: 'Bash', input }));
      this.later(500, () => {
        this.pending = {
          requestId,
          continueWith: (allowed) => {
            if (allowed) {
              this.later(600, () =>
                this.emit({ type: 'tool.finished', toolUseId, ok: true, output: '✓ 12 tests passed (1.4s)' }),
              );
              this.streamReply('All **12 tests passed**. Want me to open a PR with these changes?', 900);
            } else {
              this.emit({ type: 'tool.finished', toolUseId, ok: false, output: 'Denied by user' });
              this.streamReply("OK, I won't run the tests. What should I do instead?", 300);
            }
          },
        };
        this.emit({ type: 'approval.requested', requestId, toolName: 'Bash', input });
      });
      return;
    }
    this.streamReply(
      `Mock reply to: _${text.slice(0, 80)}_\n\nTry sending a message with the word **run** to see an approval card.`,
      300,
    );
  }

  decide(requestId: string, decision: ApprovalDecision): void {
    if (this.pending?.requestId !== requestId) return;
    const { continueWith } = this.pending;
    this.pending = undefined;
    continueWith(decision === 'allow');
  }

  interrupt(): void {
    this.clearTimers();
    if (this.pending) {
      this.emit({ type: 'approval.cancelled', requestId: this.pending.requestId });
      this.pending = undefined;
    }
    this.emit({ type: 'turn.finished', ok: false, error: 'Interrupted' });
  }

  async stop(): Promise<void> {
    this.clearTimers();
    this.emit({ type: 'exited', code: 0 });
  }

  private streamReply(text: string, delay: number): void {
    const messageId = randomUUID();
    const words = text.split(/(?<= )/);
    words.forEach((word, index) => {
      this.later(delay + index * 40, () => this.emit({ type: 'text.delta', messageId, text: word }));
    });
    const end = delay + words.length * 40 + 50;
    this.later(end, () => this.emit({ type: 'text.done', messageId, text }));
    this.later(end, () => this.emit({ type: 'usage', inputTokens: 1800 + text.length * 4, outputTokens: words.length * 2, costUsd: 0 }));
    this.later(end + 10, () => this.emit({ type: 'turn.finished', ok: true }));
  }

  private later(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
