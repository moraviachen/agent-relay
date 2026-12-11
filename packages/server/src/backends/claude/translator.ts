import type { ApprovalDecision } from '@relay/protocol';
import type { BackendEvent } from '../types.js';

/** Loose shape of a Claude Code stream-json line. Only the fields we use. */
export interface ClaudeLine {
  type: string;
  subtype?: string;
  session_id?: string;
  request_id?: string;
  request?: { subtype?: string; tool_name?: string; input?: unknown };
  message?: { id?: string; content?: unknown; usage?: ClaudeUsage };
  event?: {
    type?: string;
    message?: { id?: string };
    delta?: { type?: string; text?: string };
  };
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  usage?: ClaudeUsage;
  modelUsage?: Record<string, ModelUsage>;
  rate_limit_info?: {
    status?: string;
    resetsAt?: number;
    rateLimitType?: string;
    utilization?: number;
  };
  response?: { subtype?: string; request_id?: string; response?: unknown; error?: string };
}

/** Claude Code's per-model running totals on result lines (subagents included). */
interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
}

type Respond = (requestId: string, response: Record<string, unknown>) => void;

/**
 * Pure translation from Claude Code's stream-json protocol to `BackendEvent`s.
 * Kept separate from process handling so it can be unit-tested with recorded lines.
 */
export class ClaudeStreamTranslator {
  private streamingMessageId: string | undefined;
  /** Full text blocks per message id; Claude may split one message across lines. */
  private readonly textBlocks = new Map<string, string[]>();
  private readonly pendingApprovals = new Map<string, unknown>();
  /**
   * In stream-json input mode each turn's result carries running totals for the
   * whole process (total_cost_usd, modelUsage), so we emit the difference from
   * the previous result. Per-message output counts are placeholders and are not used.
   */
  private lastTotals = { input: 0, output: 0, cost: 0 };

  constructor(
    private readonly emit: (event: BackendEvent) => void,
    private readonly respond: Respond,
    /** Answers to control requests we sent (e.g. get_usage). */
    private readonly onControlResponse?: (requestId: string, ok: boolean, payload: unknown) => void,
  ) {}

  beginTurn(): void {
    this.emit({ type: 'turn.started' });
  }

  handle(line: ClaudeLine): void {
    switch (line.type) {
      case 'system':
        if (line.subtype === 'init') this.emit({ type: 'ready', resumeId: line.session_id });
        return;

      case 'stream_event':
        this.handleStreamEvent(line.event);
        return;

      case 'assistant':
        this.handleAssistant(line.message);
        return;

      case 'user':
        this.handleToolResults(line.message);
        return;

      case 'control_request':
        this.handleControlRequest(line);
        return;

      case 'control_cancel_request':
        if (line.request_id && this.pendingApprovals.delete(line.request_id)) {
          this.emit({ type: 'approval.cancelled', requestId: line.request_id });
        }
        return;

      case 'result':
        this.trackUsage(line);
        this.streamingMessageId = undefined;
        this.emit({
          type: 'turn.finished',
          ok: !line.is_error,
          error: line.is_error ? line.result ?? line.subtype : undefined,
        });
        return;

      case 'rate_limit_event': {
        const info = line.rate_limit_info;
        if (info?.status === 'allowed' || info?.status === 'allowed_warning' || info?.status === 'rejected') {
          this.emit({
            type: 'rateLimit',
            info: {
              status: info.status,
              resetsAt: info.resetsAt,
              rateLimitType: info.rateLimitType,
              utilization: info.utilization,
            },
          });
        }
        return;
      }

      case 'control_response': {
        const response = line.response;
        if (response?.request_id) {
          const ok = response.subtype === 'success';
          this.onControlResponse?.(response.request_id, ok, ok ? response.response : response.error);
        }
        return;
      }

      default:
        return;
    }
  }

  answerApproval(requestId: string, decision: ApprovalDecision, message?: string): void {
    if (!this.pendingApprovals.has(requestId)) return;
    const input = this.pendingApprovals.get(requestId);
    this.pendingApprovals.delete(requestId);
    this.respond(
      requestId,
      decision === 'allow'
        ? { behavior: 'allow', updatedInput: input ?? {} }
        : { behavior: 'deny', message: message || 'The user denied this action from Agent Relay.' },
    );
  }

  cancelPending(): void {
    for (const requestId of this.pendingApprovals.keys()) {
      this.emit({ type: 'approval.cancelled', requestId });
    }
    this.pendingApprovals.clear();
  }

  private handleStreamEvent(event: ClaudeLine['event']): void {
    if (!event) return;
    if (event.type === 'message_start' && event.message?.id) {
      this.streamingMessageId = event.message.id;
    } else if (
      event.type === 'content_block_delta' &&
      event.delta?.type === 'text_delta' &&
      event.delta.text &&
      this.streamingMessageId
    ) {
      this.emit({ type: 'text.delta', messageId: this.streamingMessageId, text: event.delta.text });
    }
  }

  private handleAssistant(message: ClaudeLine['message']): void {
    const blocks = asBlocks(message?.content);
    const messageId = message?.id ?? `msg-${Date.now()}`;
    for (const block of blocks) {
      if (block.type === 'text' && block.text) {
        const texts = this.textBlocks.get(messageId) ?? [];
        texts.push(block.text);
        this.textBlocks.set(messageId, texts);
        this.emit({ type: 'text.done', messageId, text: texts.join('\n\n') });
      } else if (block.type === 'tool_use' && block.id) {
        this.emit({
          type: 'tool.started',
          toolUseId: block.id,
          toolName: block.name ?? 'tool',
          input: block.input ?? {},
        });
      }
    }
  }

  /** Turn a result's running totals into a usage delta. */
  private trackUsage(line: ClaudeLine): void {
    let totals: { input: number; output: number; cost: number } | undefined;
    if (line.modelUsage && Object.keys(line.modelUsage).length > 0) {
      totals = { input: 0, output: 0, cost: 0 };
      for (const model of Object.values(line.modelUsage)) {
        totals.input +=
          (model.inputTokens ?? 0) + (model.cacheReadInputTokens ?? 0) + (model.cacheCreationInputTokens ?? 0);
        totals.output += model.outputTokens ?? 0;
        totals.cost += model.costUSD ?? 0;
      }
    } else if (typeof line.total_cost_usd === 'number') {
      // Older CLIs: no per-model totals. `usage` is per turn; cost is a running total.
      const usage = line.usage ?? {};
      totals = {
        input:
          this.lastTotals.input +
          (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
        output: this.lastTotals.output + (usage.output_tokens ?? 0),
        cost: line.total_cost_usd,
      };
    }
    if (!totals) return;
    // A crashed process can report zeros; never count backwards.
    if (totals.input + totals.output === 0 && totals.cost === 0) return;
    const delta = {
      inputTokens: Math.max(0, totals.input - this.lastTotals.input),
      outputTokens: Math.max(0, totals.output - this.lastTotals.output),
      costUsd: Math.max(0, totals.cost - this.lastTotals.cost),
    };
    this.lastTotals = {
      input: Math.max(totals.input, this.lastTotals.input),
      output: Math.max(totals.output, this.lastTotals.output),
      cost: Math.max(totals.cost, this.lastTotals.cost),
    };
    if (delta.inputTokens || delta.outputTokens || delta.costUsd) this.emit({ type: 'usage', ...delta });
  }

  private handleToolResults(message: ClaudeLine['message']): void {
    for (const block of asBlocks(message?.content)) {
      if (block.type !== 'tool_result' || !block.tool_use_id) continue;
      this.emit({
        type: 'tool.finished',
        toolUseId: block.tool_use_id,
        ok: !block.is_error,
        output: stringifyToolOutput(block.content),
      });
    }
  }

  private handleControlRequest(line: ClaudeLine): void {
    const requestId = line.request_id;
    if (!requestId) return;
    if (line.request?.subtype !== 'can_use_tool') {
      // Hooks and other interactive requests aren't supported yet: refuse safely.
      this.respond(requestId, { behavior: 'deny', message: 'Unsupported interactive request.' });
      return;
    }
    const input = line.request.input ?? {};
    this.pendingApprovals.set(requestId, input);
    this.emit({
      type: 'approval.requested',
      requestId,
      toolName: line.request.tool_name ?? 'tool',
      input,
    });
  }
}

function asBlocks(content: unknown): ContentBlock[] {
  return Array.isArray(content) ? (content as ContentBlock[]) : [];
}

function stringifyToolOutput(content: unknown): string | undefined {
  if (content == null) return undefined;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: { type?: string; text?: string }) => (part.type === 'text' ? part.text ?? '' : `[${part.type}]`))
      .join('\n');
  }
  return JSON.stringify(content);
}
