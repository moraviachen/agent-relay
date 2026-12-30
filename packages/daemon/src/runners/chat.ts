/**
 * Writes chat replies with a real agent on this machine. A chat has no project
 * and no tools: the agent starts in its own empty folder,
 * ~/.agent-relay/chats/<chatId>, with every tool removed, and anything it
 * still asks to use is denied. Each reply continues the agent's own saved
 * conversation (Claude Code's --resume), so earlier messages aren't resent.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentProfile } from '@relay/agents';
import type { ChatTurn } from '@relay/protocol/v2';
import { forChat } from '../config.js';
import { converse, type ConverseOptions } from '../converse.js';
import type { ChatReply, ChatRunner } from './types.js';

export interface AgentChatRunnerOptions {
  /** Agents a chat may use. */
  profiles: AgentProfile[];
  /** Agents switched off in daemon.json. */
  disabled?: Set<string>;
  /** Where each chat's empty folder goes, e.g. ~/.agent-relay/chats. */
  chatRoot: string;
  /** Longest one reply may take. Default 14 minutes (the relay gives up at 15). */
  timeoutMs?: number;
  /** For tests: what runs the agent. */
  converse?: typeof converse;
}

/** Anything a chat agent asks to use is refused: chats have no tools. */
const NO_TOOLS: ConverseOptions['policy'] = () => ({ allow: false, reason: 'Chats have no tools. Answer from what you know.' });

export class AgentChatRunner implements ChatRunner {
  constructor(private readonly options: AgentChatRunnerOptions) {}

  async reply(turn: ChatTurn, signal: AbortSignal, onText: (textSoFar: string) => void): Promise<ChatReply> {
    const profile = this.profile(turn);
    const cwd = join(this.options.chatRoot, turn.chatId);
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const run = this.options.converse ?? converse;
    const once = (resumeId: string | undefined) =>
      run(profile, {
        cwd,
        prompt: turn.prompt,
        policy: NO_TOOLS,
        signal,
        timeoutMs: this.options.timeoutMs ?? 14 * 60_000,
        onText,
        ...(resumeId ? { resumeId } : {}),
      });
    let conversation;
    try {
      conversation = await once(turn.resumeId);
    } catch (error) {
      // The saved conversation is gone (cleared, or Claude Code was reinstalled): start a new one.
      if (!turn.resumeId || signal.aborted || !/no conversation found|session.*not found/i.test((error as Error).message)) throw error;
      conversation = await once(undefined);
    }
    return {
      text: conversation.text || '(no reply)',
      ...(conversation.resumeId ? { resumeId: conversation.resumeId } : {}),
      usage: {
        agent: turn.agent.agent,
        model: profile.model ?? 'default',
        inputTokens: conversation.inputTokens,
        outputTokens: conversation.outputTokens,
        costUsd: conversation.costUsd,
      },
    };
  }

  private profile(turn: ChatTurn): AgentProfile {
    const { agent, model } = turn.agent;
    if (this.options.disabled?.has(agent)) throw new Error(`${agent} is switched off in this machine's daemon.json`);
    const profile = this.options.profiles.find((p) => p.id === agent);
    if (!profile) throw new Error(`This machine has no agent "${agent}"`);
    return forChat(model ? { ...profile, model } : profile);
  }
}
