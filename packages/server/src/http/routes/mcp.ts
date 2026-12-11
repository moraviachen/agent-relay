import type { FastifyInstance } from 'fastify';
import type { DelegationService, ToolResult } from '../../delegation/DelegationService.js';
import { CANCEL_TOOL, CHECK_TOOL, DELEGATE_TOOL, MCP_SERVER_NAME } from '../../delegation/policy.js';
import { HttpError } from '../../sessions/SessionManager.js';

/**
 * A minimal MCP server (Streamable HTTP transport, JSON responses only) that
 * gives one orchestrator session its delegation tools. Each session has its
 * own URL and secret: /mcp/<session id>.
 */

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: DELEGATE_TOOL,
    description:
      'Hand a routine, well-specified coding task to a local model working in the same folder. ' +
      'It can read and edit files but cannot run commands. Returns its changes and summary, or "still running". ' +
      'Pass worker_id to send feedback to a previous worker instead of starting a new one.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Self-contained brief: files, behaviour, constraints, definition of done. Or feedback, when worker_id is set.' },
        worker_id: { type: 'string', description: 'Optional: a previous worker to continue with feedback.' },
      },
      required: ['task'],
    },
  },
  {
    name: CHECK_TOOL,
    description: 'Wait for a running worker and return its result, or "still running".',
    inputSchema: {
      type: 'object',
      properties: { worker_id: { type: 'string' } },
      required: ['worker_id'],
    },
  },
  {
    name: CANCEL_TOOL,
    description: "Stop a running worker. Its partial edits stay on disk.",
    inputSchema: {
      type: 'object',
      properties: { worker_id: { type: 'string' } },
      required: ['worker_id'],
    },
  },
];

export function registerMcpRoutes(app: FastifyInstance, delegation: DelegationService): void {
  app.post<{ Params: { sessionId: string }; Body: JsonRpcRequest | JsonRpcRequest[] }>(
    '/mcp/:sessionId',
    async (request, reply) => {
      const { sessionId } = request.params;
      if (!delegation.authorize(sessionId, request.headers.authorization)) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }
      const messages = Array.isArray(request.body) ? request.body : [request.body];
      const responses = (await Promise.all(messages.map((m) => handle(delegation, sessionId, m)))).filter(
        (r): r is object => r !== undefined,
      );
      if (responses.length === 0) return reply.code(202).send();
      return reply.send(Array.isArray(request.body) ? responses : responses[0]);
    },
  );

  // This server never pushes messages, so there's no SSE stream to open.
  app.get('/mcp/:sessionId', async (_request, reply) => reply.code(405).send());
  app.delete('/mcp/:sessionId', async (_request, reply) => reply.code(405).send());
}

async function handle(
  delegation: DelegationService,
  sessionId: string,
  message: JsonRpcRequest,
): Promise<object | undefined> {
  if (!message || typeof message.method !== 'string') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
  }
  // Notifications (no id) get no response.
  if (message.id === undefined || message.id === null) return undefined;
  const reply = (result: object) => ({ jsonrpc: '2.0', id: message.id, result });

  switch (message.method) {
    case 'initialize':
      return reply({
        protocolVersion: typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: `agent-${MCP_SERVER_NAME}`, version: '0.2.0' },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const result = await callTool(delegation, sessionId, message.params ?? {});
      return reply({ content: [{ type: 'text', text: result.text }], isError: result.isError ?? false });
    }
    default:
      return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
  }
}

async function callTool(
  delegation: DelegationService,
  sessionId: string,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  const str = (key: string) => (typeof args[key] === 'string' ? (args[key] as string).trim() : undefined);
  try {
    switch (params.name) {
      case DELEGATE_TOOL: {
        const task = str('task');
        if (!task) return { text: 'task is required', isError: true };
        return await delegation.delegate(sessionId, task, str('worker_id') || undefined);
      }
      case CHECK_TOOL:
        return await delegation.check(sessionId, str('worker_id') ?? '');
      case CANCEL_TOOL:
        return await delegation.cancel(sessionId, str('worker_id') ?? '');
      default:
        return { text: `Unknown tool ${String(params.name)}`, isError: true };
    }
  } catch (error) {
    return { text: error instanceof HttpError || error instanceof Error ? error.message : 'Tool failed', isError: true };
  }
}
