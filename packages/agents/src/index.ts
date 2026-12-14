// Agent backends shared by the v1 server and the v2 Mac daemon: how to run
// Claude Code (on Claude or on a local Ollama model) and turn its output into
// backend events. Nothing here knows about HTTP, sessions or the relay.
export type {
  AgentBackend,
  AgentProcess,
  BackendEvent,
  BackendStartOptions,
  DelegationAccess,
  RateLimitInfo,
} from './types.js';
export { defaultAgents, type AgentProfile } from './profile.js';
export { buildArgs, ClaudeCodeBackend } from './claude/ClaudeCodeBackend.js';
export { checkOllamaModel } from './claude/ollama.js';
export { ClaudeStreamTranslator, type ClaudeLine } from './claude/translator.js';
export { probeClaudeUsage, type ClaudeUsageReply } from './claude/usageProbe.js';
export { MockBackend } from './mock/MockBackend.js';
export { augmentedPath, commandExists, resolveCommand } from './util/commandExists.js';
