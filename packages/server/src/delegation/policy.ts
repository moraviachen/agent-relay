/** MCP server name the relay registers in Claude Code; tools appear as mcp__relay__<tool>. */
export const MCP_SERVER_NAME = 'relay';

export const DELEGATE_TOOL = 'delegate_to_local';
export const CHECK_TOOL = 'check_worker';
export const CANCEL_TOOL = 'cancel_worker';

export const DELEGATION_TOOL_NAMES = [DELEGATE_TOOL, CHECK_TOOL, CANCEL_TOOL].map(
  (tool) => `mcp__${MCP_SERVER_NAME}__${tool}`,
);

export function isDelegationToolName(name: string): boolean {
  return DELEGATION_TOOL_NAMES.includes(name);
}

/**
 * Appended to the orchestrator's system prompt. Edit this to change how eagerly
 * Claude hands work to the local model.
 */
export function delegationPolicy(workerLabel: string): string {
  return `
# Delegating to a local model

You can hand coding tasks to a cheaper local model ("${workerLabel}") with the
${DELEGATE_TOOL} tool. The user enabled this to save Claude usage on routine work.
The worker shares this folder, can read and edit files, but cannot run shell commands.
It is much less capable than you, and slow.

Delegate when a task is routine and well specified: boilerplate, a component or
function with a clear spec, tests for existing code, mechanical refactors, docs,
styling. Do it yourself when the task is ambiguous, subtle, spans many files, or
when writing a precise brief would cost about as much as doing it.

How to delegate well:
1. Explore just enough to write a precise, self-contained brief: exact file paths,
   function names, expected behaviour, constraints, and what "done" means.
   The worker has no memory of your conversation.
2. Call ${DELEGATE_TOOL}. If it reports "running", call ${CHECK_TOOL} until done.
3. Review: read the changed files it lists, and run tests or a build yourself.
4. If the result is close, fix it yourself. If it is wrong, call ${DELEGATE_TOOL}
   again with the same worker_id and specific feedback (at most two reworks), or
   revert and do it yourself.
5. Tell the user briefly what was delegated and whether you had to fix it.
`.trim();
}
