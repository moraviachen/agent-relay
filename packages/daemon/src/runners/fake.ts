import type { AssignedStep, ChatTurn } from '@relay/protocol/v2';
import type { ChatReply, ChatRunner, StepRunner } from './types.js';

/** The output a well-behaved agent would give, without running one. */
export function fakeOutput(step: AssignedStep): unknown {
  switch (step.input.kind) {
    case 'plan':
      return {
        tasks: [
          { title: 'First part', detail: `Pretend plan for: ${step.input.prompt}` },
          { title: 'Second part', detail: '' },
        ],
      };
    case 'implement':
      return { summary: `Pretended to do "${step.input.task.title}"` };
    case 'review':
      return { verdict: 'approve', summary: 'Pretend review: looks fine' };
  }
}

/** Milestone 3 stand-in for real agents: waits a moment, then returns fakeOutput. */
export class FakeRunner implements StepRunner {
  constructor(private readonly delayMs = 3000) {}

  run(step: AssignedStep, signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(fakeOutput(step)), this.delayMs);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      });
    });
  }
}

/** Chats without an agent: echoes your message back a word at a time. */
export class FakeChatRunner implements ChatRunner {
  constructor(private readonly wordMs = 40) {}

  reply(turn: ChatTurn, signal: AbortSignal, onText: (textSoFar: string) => void): Promise<ChatReply> {
    const words = `You said: ${turn.prompt}`.split(/(\s+)/);
    return new Promise((resolve, reject) => {
      let i = 0;
      const timer = setInterval(() => {
        i += 2;
        const text = words.slice(0, i).join('');
        if (i >= words.length) {
          clearInterval(timer);
          resolve({ text, resumeId: turn.resumeId ?? `fake-${turn.chatId}` });
        } else onText(text);
      }, this.wordMs);
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        reject(new Error('aborted'));
      });
    });
  }
}
