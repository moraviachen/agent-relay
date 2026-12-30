/**
 * Runs one agent conversation to the end: start Claude Code (on Claude or a
 * local model), send one prompt, answer its permission requests with a
 * policy, and return its final text and usage.
 */
import { ClaudeCodeBackend, type AgentProfile } from '@relay/agents';
import type { ToolPolicy } from './policy.js';

export interface Conversation {
  /** Every assistant message, in order, joined. */
  text: string;
  /** The agent's id for this conversation, to continue it later. */
  resumeId?: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Permission decisions made, for logs and tests. */
  decisions: Array<{ tool: string; input: unknown; allowed: boolean }>;
  /** Everything that happened, in order, for ~/.agent-relay/logs. */
  transcript: TranscriptEntry[];
}

export type TranscriptEntry = { at: number } & (
  | { type: 'prompt'; profile: string; model?: string; text: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; tool: string; input: unknown }
  | { type: 'tool_result'; ok: boolean; output?: string }
  | { type: 'permission'; tool: string; input: unknown; allowed: boolean; reason?: string; asked?: boolean }
  | { type: 'asking'; tool: string; input: unknown; reason: string }
  | { type: 'end'; ok: boolean; error?: string; inputTokens: number; outputTokens: number; costUsd: number }
);

/** Claude's usage limit stopped the conversation; try again at `retryAt` (ms). */
export class RateLimitedError extends Error {
  constructor(readonly retryAt: number) {
    super(`Claude's usage limit was reached; trying again at ${new Date(retryAt).toLocaleTimeString()}`);
  }
}

export interface ToolRequest {
  tool: string;
  input: unknown;
  reason: string;
}

export interface ConverseOptions {
  cwd: string;
  prompt: string;
  policy: ToolPolicy;
  signal: AbortSignal;
  timeoutMs: number;
  /** Called once with the transcript, whether the conversation succeeded or not. */
  onTranscript?: (transcript: TranscriptEntry[]) => void;
  /** Asks you (on your phone) about a request the policy leaves open. */
  ask?: (request: ToolRequest) => Promise<{ allow: boolean; message?: string }>;
  /** Continue this earlier conversation (from `Conversation.resumeId`). */
  resumeId?: string;
  /** Called as the reply is written, with all of it so far. */
  onText?: (textSoFar: string) => void;
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

export async function converse(profile: AgentProfile, options: ConverseOptions): Promise<Conversation> {
  const backend = new ClaudeCodeBackend(profile);
  const availability = await backend.checkAvailability();
  if (!availability.available) throw new Error(`${profile.label} isn't available: ${availability.reason ?? 'unknown reason'}`);
  if (options.signal.aborted) throw new Error('aborted');

  return new Promise<Conversation>((resolve, reject) => {
    /** Each assistant message by id, in order: complete, or as far as it has streamed. */
    const messages = new Map<string, string>();
    const soFar = () => [...messages.values()].filter(Boolean).join('\n\n');
    const result: Conversation = { text: '', inputTokens: 0, outputTokens: 0, costUsd: 0, decisions: [], transcript: [] };
    const note = (entry: DistributiveOmit<TranscriptEntry, 'at'>) => result.transcript.push({ at: Date.now(), ...entry } as TranscriptEntry);
    note({ type: 'prompt', profile: profile.id, model: profile.model, text: options.prompt });
    let settled = false;
    let limitedUntil: number | undefined;

    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      note({ type: 'end', ok: !error, error: error?.message, inputTokens: result.inputTokens, outputTokens: result.outputTokens, costUsd: result.costUsd });
      options.onTranscript?.(result.transcript);
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      void agent.stop().catch(() => {});
      if (error) reject(error);
      else resolve({ ...result, text: soFar() });
    };
    const onAbort = () => settle(new Error('aborted'));
    const timer = setTimeout(() => settle(new Error(`timed out after ${Math.round(options.timeoutMs / 60_000)} min`)), options.timeoutMs);
    options.signal.addEventListener('abort', onAbort);

    const agent = backend.start({ workdir: options.cwd, ...(options.resumeId ? { resumeId: options.resumeId } : {}) }, (event) => {
      switch (event.type) {
        case 'ready':
          if (event.resumeId) result.resumeId = event.resumeId;
          return;
        case 'text.delta':
          if (!options.onText) return;
          messages.set(event.messageId, (messages.get(event.messageId) ?? '') + event.text);
          options.onText(soFar());
          return;
        case 'text.done':
          messages.set(event.messageId, event.text);
          note({ type: 'text', text: event.text });
          options.onText?.(soFar());
          return;
        case 'tool.started':
          note({ type: 'tool', tool: event.toolName, input: event.input });
          return;
        case 'tool.finished':
          note({ type: 'tool_result', ok: event.ok, output: event.output?.slice(0, 2000) });
          return;
        case 'usage':
          result.inputTokens += event.inputTokens;
          result.outputTokens += event.outputTokens;
          result.costUsd += event.costUsd;
          return;
        case 'approval.requested': {
          const { requestId, toolName: tool, input } = event;
          const answer = (allowed: boolean, reason: string | undefined, asked: boolean) => {
            if (settled) return;
            result.decisions.push({ tool, input, allowed });
            note({ type: 'permission', tool, input, allowed, reason: allowed ? undefined : reason, asked });
            agent.decide(requestId, allowed ? 'allow' : 'deny', allowed ? undefined : reason);
          };
          const verdict = options.policy(tool, input);
          if (verdict.allow) return answer(true, undefined, false);
          if (verdict.ask && options.ask) {
            note({ type: 'asking', tool, input, reason: verdict.reason });
            options.ask({ tool, input, reason: verdict.reason }).then(
              (decision) => answer(decision.allow, decision.message || 'You denied this from your phone.', true),
              () => answer(false, 'No answer came back.', true),
            );
            return;
          }
          return answer(false, verdict.reason, false);
        }
        case 'rateLimit':
          if (event.info.status === 'rejected') {
            const resetsAt = event.info.resetsAt;
            limitedUntil = resetsAt ? resetsAt * 1000 : Date.now() + 15 * 60_000;
          }
          return;
        case 'turn.finished':
          if (event.ok) return settle();
          return settle(limitError(event.error) ?? new Error(event.error ?? 'the agent stopped with an error'));
        case 'exited':
          return settle(limitError(event.error) ?? new Error(`the agent exited before finishing${event.error ? `: ${event.error.slice(-500)}` : ''}`));
        default:
          return;
      }
    });
    agent.send(options.prompt);

    /** Was this failure Claude's usage limit? Then it's worth waiting, not retrying now. */
    function limitError(message: string | undefined): RateLimitedError | undefined {
      if (limitedUntil) return new RateLimitedError(limitedUntil);
      if (message && /usage limit|limit reached|rate limit/i.test(message)) return new RateLimitedError(Date.now() + 15 * 60_000);
      return undefined;
    }
  });
}
