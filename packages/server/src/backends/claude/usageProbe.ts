import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import type { AgentProfile } from '../../config.js';
import { augmentedPath, resolveCommand } from '../../util/commandExists.js';

interface WindowData {
  utilization: number | null;
  resets_at: string | null;
}

/** The parts of Claude Code's `get_usage` control reply that Relay reads. */
export interface ClaudeUsageReply {
  subscription_type?: string | null;
  rate_limits_available?: boolean;
  rate_limits?: {
    five_hour?: WindowData | null;
    seven_day?: WindowData | null;
    seven_day_opus?: WindowData | null;
    seven_day_sonnet?: WindowData | null;
    model_scoped?: Array<WindowData & { display_name: string }>;
  } | null;
}

/**
 * Asks Claude Code for the data behind its `/usage` command (plan windows and
 * how much of each is used). Claude Code fetches this with its own sign-in, so
 * Relay never touches credentials. Starts a short-lived `claude` process that
 * sends no prompt, so it uses no tokens.
 *
 * `get_usage` is marked experimental in Claude Code; any failure resolves to
 * undefined and Relay falls back to the limit events it sees during sessions.
 */
export function probeClaudeUsage(profile: AgentProfile, timeoutMs = 25_000): Promise<ClaudeUsageReply | undefined> {
  const command = resolveCommand(profile.command);
  if (!command) return Promise.resolve(undefined);

  return new Promise((resolve) => {
    const requestId = randomUUID();
    let settled = false;
    const child = spawn(
      command,
      ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      { cwd: homedir(), env: { ...process.env, PATH: augmentedPath(), ...profile.env }, stdio: 'pipe' },
    );

    const finish = (reply: ClaudeUsageReply | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      setTimeout(() => child.kill('SIGTERM'), 1000).unref();
      resolve(reply);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);

    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const message = JSON.parse(line) as {
          type?: string;
          response?: { subtype?: string; request_id?: string; response?: ClaudeUsageReply };
        };
        if (message.type === 'control_response' && message.response?.request_id === requestId) {
          finish(message.response.subtype === 'success' ? message.response.response : undefined);
        }
      } catch {
        // ignore non-JSON lines
      }
    });
    child.on('error', () => finish(undefined));
    child.on('exit', () => finish(undefined));
    child.stdin.on('error', () => undefined);
    child.stdin.write(
      JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n',
    );
  });
}
