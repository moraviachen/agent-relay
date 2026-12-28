/**
 * Runs job steps with real agents on this Mac:
 *
 *   plan       Claude, read-only, returns the task list
 *   implement  the local model, file edits only, one task; the result is committed to the job branch
 *   review     Claude, read-only plus test commands, returns approve / rework / reject
 *
 * Each attempt works in its own worktree (see workspace.ts).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentProfile } from '@relay/agents';
import type { AssignedStep, UsageReport } from '@relay/protocol/v2';
import { converse, type Conversation, type TranscriptEntry } from '../converse.js';
import { git } from '../git.js';
import { implementPolicy, planPolicy, reviewPolicy } from '../policy.js';
import { implementPrompt, parseJsonAnswer, planPrompt, reviewPrompt } from '../prompts.js';
import { addWorktree, commitAndAdvance, ensureBranch, resolveProject } from '../workspace.js';
import type { StepContext, StepRunner } from './types.js';

export interface AgentRunnerOptions {
  planner: AgentProfile;
  worker: AgentProfile;
  reviewer: AgentProfile;
  allowedWorkdirs: string[];
  /** Where worktrees go, e.g. ~/.agent-relay/worktrees. */
  worktreeRoot: string;
  reviewCommands: string[];
  /** Longest one step may take. */
  stepTimeoutMs: number;
  /** Where each attempt's conversation is saved as JSON lines, e.g. ~/.agent-relay/logs. Off when unset. */
  logDir?: string;
  log?: (message: string) => void;
}

const MAX_DIFF_CHARS = 100_000;

export class AgentRunner implements StepRunner {
  private readonly usage = new Map<string, UsageReport>();

  constructor(private readonly options: AgentRunnerOptions) {}

  async run(step: AssignedStep, signal: AbortSignal, context?: StepContext): Promise<unknown> {
    const repo = await resolveProject(step.projectPath, this.options.allowedWorkdirs);
    const { tip, base } = await ensureBranch(repo, step.branch);
    const worktree = await addWorktree(repo, this.options.worktreeRoot, [step.jobId, `${step.stepId}-${step.attempt}`], tip);
    const talk = async (profile: AgentProfile, prompt: string, policy: Parameters<typeof converse>[1]['policy']) => {
      const conversation = await converse(profile, {
        cwd: worktree.dir,
        prompt,
        policy,
        signal,
        timeoutMs: this.options.stepTimeoutMs,
        onTranscript: (transcript) => this.saveTranscript(step, transcript),
        ask: context?.ask,
      });
      this.record(step, profile, conversation);
      return conversation;
    };

    try {
      switch (step.input.kind) {
        case 'plan': {
          const answer = await talk(this.options.planner, planPrompt(step.input), planPolicy(worktree.dir));
          return parseJsonAnswer(answer.text);
        }
        case 'implement': {
          const input = step.input;
          const answer = await talk(this.options.worker, implementPrompt(input), implementPolicy(worktree.dir));
          const summary = lastParagraphs(answer.text);
          const message = `${input.reworkNotes ? 'Address review notes' : input.task.title}\n\nRelay-Job: ${step.jobId}\nRelay-Step: ${step.stepId}`;
          const { committed } = await commitAndAdvance(repo, worktree, step.branch, tip, message);
          // An implement step that changes nothing is a failed attempt: retrying is
          // cheap (local model), while reviewing an empty branch costs Claude tokens.
          if (!committed) throw new Error(`${this.options.worker.label} changed no files. It replied: ${summary.slice(0, 300) || '(nothing)'}`);
          return { summary };
        }
        case 'review': {
          const full = await git(repo, ['diff', base, tip]);
          const diff = full.slice(0, MAX_DIFF_CHARS);
          const prompt = reviewPrompt(step.input, {
            branch: step.branch,
            diff,
            truncated: diff.length < full.length,
            commands: this.options.reviewCommands,
          });
          const answer = await talk(this.options.reviewer, prompt, reviewPolicy(worktree.dir, this.options.reviewCommands));
          return parseJsonAnswer(answer.text);
        }
      }
    } finally {
      await worktree.remove();
    }
  }

  private saveTranscript(step: AssignedStep, transcript: TranscriptEntry[]): void {
    if (!this.options.logDir) return;
    try {
      const dir = join(this.options.logDir, step.jobId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const lines = transcript.map((entry) => JSON.stringify({ step: step.stepId, kind: step.kind, attempt: step.attempt, ...entry }));
      appendFileSync(join(dir, `${step.stepId}-${step.attempt}.jsonl`), lines.join('\n') + '\n', { mode: 0o600 });
    } catch (error) {
      this.options.log?.(`couldn't save the transcript: ${(error as Error).message}`);
    }
  }

  takeUsage(step: AssignedStep): UsageReport | undefined {
    const key = `${step.stepId}:${step.attempt}`;
    const usage = this.usage.get(key);
    this.usage.delete(key);
    return usage;
  }

  /** Usage is added up per attempt, across its conversations, and reported with the result. */
  private record(step: AssignedStep, profile: AgentProfile, conversation: Conversation): void {
    const denied = conversation.decisions.filter((d) => !d.allowed).map((d) => d.tool);
    if (denied.length) this.options.log?.(`denied ${denied.join(', ')} during ${step.kind} step ${step.stepId}`);
    const key = `${step.stepId}:${step.attempt}`;
    const previous = this.usage.get(key);
    this.usage.set(key, {
      model: profile.model ?? profile.id,
      inputTokens: (previous?.inputTokens ?? 0) + conversation.inputTokens,
      outputTokens: (previous?.outputTokens ?? 0) + conversation.outputTokens,
      // Claude Code prices every model as if it were Claude; a local model costs nothing.
      costUsd: (previous?.costUsd ?? 0) + (isLocal(profile) ? 0 : conversation.costUsd),
    });
  }
}

function isLocal(profile: AgentProfile): boolean {
  return Boolean(profile.ollamaUrl || /localhost|127\.0\.0\.1/.test(profile.env?.ANTHROPIC_BASE_URL ?? ''));
}

function lastParagraphs(text: string): string {
  return text.trim().slice(-4000);
}

export function defaultWorktreeRoot(relayHome: string): string {
  return join(relayHome, 'worktrees');
}

export function defaultLogDir(relayHome: string): string {
  return join(relayHome, 'logs');
}
