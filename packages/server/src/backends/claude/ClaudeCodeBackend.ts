import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { ApprovalDecision } from '@relay/protocol';
import type { AgentProfile } from '../../config.js';
import type { AgentBackend, AgentProcess, BackendEvent, BackendStartOptions, DelegationAccess } from '../types.js';
import { augmentedPath, resolveCommand } from '../../util/commandExists.js';
import { checkOllamaModel } from './ollama.js';
import { delegationPolicy, DELEGATION_TOOL_NAMES } from '../../delegation/policy.js';
import { ClaudeStreamTranslator, type ClaudeLine } from './translator.js';

/**
 * Runs Claude Code headless as one long-lived process per session:
 *
 *   claude -p --input-format stream-json --output-format stream-json
 *          --permission-prompt-tool stdio [--model m] [--resume <id>]
 *
 * Instructions go in on stdin as JSON lines; progress comes out on stdout as
 * JSON lines. With `--permission-prompt-tool stdio`, permission prompts arrive
 * as `control_request { subtype: "can_use_tool" }` and we answer them with a
 * `control_response` once you tap Allow or Deny.
 *
 * One class serves every profile: a local-model profile is the same CLI with
 * ANTHROPIC_BASE_URL pointed at Ollama and a --model flag.
 */
export class ClaudeCodeBackend implements AgentBackend {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly isLocal: boolean;
  readonly supportsDelegation = true;

  constructor(private readonly profile: AgentProfile) {
    this.id = profile.id;
    this.label = profile.label;
    this.description = profile.description ?? 'Claude Code CLI running on this Mac';
    this.isLocal = Boolean(profile.ollamaUrl || profile.env?.ANTHROPIC_BASE_URL?.includes('localhost'));
  }

  async checkAvailability(): Promise<{ available: boolean; reason?: string }> {
    if (!resolveCommand(this.profile.command)) {
      return {
        available: false,
        reason:
          this.profile.command === 'claude'
            ? 'Claude Code isn\'t installed. Run: curl -fsSL https://claude.ai/install.sh | bash'
            : `"${this.profile.command}" not found`,
      };
    }
    if (this.profile.ollamaUrl && this.profile.model) {
      return checkOllamaModel(this.profile.ollamaUrl, this.profile.model);
    }
    return { available: true };
  }

  start(options: BackendStartOptions, emit: (event: BackendEvent) => void): AgentProcess {
    return new ClaudeCodeProcess(this.profile, options, emit);
  }
}

export function buildArgs(profile: AgentProfile, options: BackendStartOptions): string[] {
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool', 'stdio',
    '--permission-mode', profile.permissionMode,
    ...(profile.model ? ['--model', profile.model] : []),
    ...(profile.disallowedTools?.length ? ['--disallowedTools', profile.disallowedTools.join(',')] : []),
    ...(options.resumeId ? ['--resume', options.resumeId] : []),
    ...(options.delegation ? delegationArgs(options.delegation) : []),
    ...(profile.extraArgs ?? []),
  ];
}

/** Gives the agent the relay's MCP tools, pre-approved, plus instructions on when to use them. */
function delegationArgs(access: DelegationAccess): string[] {
  const mcpConfig = {
    mcpServers: {
      relay: { type: 'http', url: access.mcpUrl, headers: { Authorization: `Bearer ${access.secret}` } },
    },
  };
  return [
    '--mcp-config', JSON.stringify(mcpConfig),
    '--allowedTools', DELEGATION_TOOL_NAMES.join(','),
    '--append-system-prompt', delegationPolicy(access.workerLabel),
  ];
}

class ClaudeCodeProcess implements AgentProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly translator: ClaudeStreamTranslator;
  private exited = false;
  private stderrTail = '';

  constructor(
    profile: AgentProfile,
    options: BackendStartOptions,
    private readonly emit: (event: BackendEvent) => void,
  ) {
    this.translator = new ClaudeStreamTranslator(emit, (requestId, response) =>
      this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }),
    );

    // Resolve the CLI ourselves: the server's PATH may be shorter than your Terminal's.
    const command = resolveCommand(profile.command) ?? profile.command;
    this.child = spawn(command, buildArgs(profile, options), {
      cwd: options.workdir,
      env: { ...process.env, PATH: augmentedPath(), ...profile.env },
      stdio: 'pipe',
    });

    createInterface({ input: this.child.stdout }).on('line', (line) => {
      if (!line.trim()) return;
      let parsed: ClaudeLine;
      try {
        parsed = JSON.parse(line) as ClaudeLine;
      } catch {
        return; // Non-JSON noise; ignore.
      }
      this.translator.handle(parsed);
    });

    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000);
    });

    this.child.on('error', (error) => this.finish(null, error.message));
    this.child.on('exit', (code) => this.finish(code, code === 0 ? undefined : this.stderrTail.trim() || undefined));
  }

  send(text: string): void {
    this.translator.beginTurn();
    this.write({ type: 'user', message: { role: 'user', content: text } });
  }

  decide(requestId: string, decision: ApprovalDecision, message?: string): void {
    this.translator.answerApproval(requestId, decision, message);
  }

  interrupt(): void {
    this.write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } });
  }

  async stop(): Promise<void> {
    if (this.exited) return;
    this.child.stdin.end();
    const killTimer = setTimeout(() => this.child.kill('SIGTERM'), 3000);
    await new Promise<void>((resolve) => this.child.once('exit', () => resolve()));
    clearTimeout(killTimer);
  }

  private write(message: unknown): void {
    if (this.exited || !this.child.stdin.writable) return;
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private finish(code: number | null, error?: string): void {
    if (this.exited) return;
    this.exited = true;
    this.translator.cancelPending();
    this.emit({ type: 'exited', code, error });
  }
}
