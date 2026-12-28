import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentProfile } from '@relay/agents';
import { converse } from './converse.js';

/**
 * Asks a model to say PONG through Claude Code, the same way steps talk to it.
 * A model that can't (unreachable, or a context too small for Claude Code's
 * instructions, so your message is cut off) would fail every implement step.
 */
export async function checkModel(profile: AgentProfile, timeoutMs = 180_000): Promise<{ ok: boolean; detail: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'relay-check-'));
  try {
    const reply = await converse(profile, {
      cwd: dir,
      prompt: 'This is a connection check. Reply with exactly the word PONG and nothing else. Do not use any tools.',
      policy: () => ({ allow: false, reason: 'No tools during the connection check.' }),
      signal: new AbortController().signal,
      timeoutMs,
    });
    const text = reply.text.trim();
    return /\bPONG\b/i.test(text)
      ? { ok: true, detail: `${profile.label} answered` }
      : { ok: false, detail: `${profile.label} didn't follow a one-line instruction. It replied: ${text.slice(0, 200) || '(nothing)'}` };
  } catch (error) {
    return { ok: false, detail: `${profile.label} didn't answer: ${(error as Error).message}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
