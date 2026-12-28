/**
 * What each kind of step may do on this Mac, decided here, whatever the relay
 * sends. Claude Code asks before anything that isn't plainly safe; these
 * functions answer for you.
 */
import { isAbsolute, relative, resolve } from 'node:path';

export type ToolVerdict = { allow: true } | { allow: false; reason: string };
export type ToolPolicy = (toolName: string, input: unknown) => ToolVerdict;

/** Commands that only look. */
export const READ_ONLY_COMMANDS = ['ls', 'cat', 'head', 'tail', 'wc', 'find', 'grep', 'rg', 'tree', 'pwd', 'git status', 'git log', 'git diff', 'git show'];

/** Commands a reviewer may run to check the work. Override with reviewCommands in daemon.json. */
export const DEFAULT_REVIEW_COMMANDS = [
  'npm test', 'npm run test', 'npm run typecheck', 'npm run lint', 'npm run build',
  'npx vitest run', 'npx tsc', 'pnpm test', 'yarn test',
  'pytest', 'python -m pytest', 'go test', 'go vet', 'cargo test', 'cargo check', 'make test',
];

const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** A single command with no chaining, pipes, redirects or substitutions. */
export function isSimpleCommand(command: string): boolean {
  return command.trim().length > 0 && !/[;&|`$<>\n\\(){}]/.test(command);
}

export function commandAllowed(command: unknown, allowed: string[]): boolean {
  if (typeof command !== 'string' || !isSimpleCommand(command)) return false;
  const normalized = command.trim().replace(/\s+/g, ' ');
  return allowed.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix} `));
}

function inside(root: string, path: unknown): boolean {
  if (typeof path !== 'string' || !path) return false;
  const rel = relative(root, resolve(root, path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.split(/[\\/]/).includes('node_modules'));
}

function pathOf(input: unknown): unknown {
  const value = input as { file_path?: unknown; path?: unknown; notebook_path?: unknown } | undefined;
  return value?.file_path ?? value?.notebook_path ?? value?.path;
}

function readsInside(root: string, toolName: string, input: unknown): ToolVerdict | undefined {
  if (!READ_TOOLS.has(toolName)) return undefined;
  const path = pathOf(input);
  if (path === undefined || inside(root, path)) return { allow: true };
  return { allow: false, reason: 'Only files inside this project can be read.' };
}

/** Planning: read anything in the worktree, run read-only commands, change nothing. */
export function planPolicy(root: string): ToolPolicy {
  return (toolName, input) =>
    readsInside(root, toolName, input) ??
    (toolName === 'Bash' && commandAllowed((input as { command?: unknown })?.command, READ_ONLY_COMMANDS)
      ? { allow: true }
      : { allow: false, reason: 'Planning is read-only here. Reply with the plan instead.' });
}

/** Implementing: edit files inside the worktree (not node_modules); no commands. */
export function implementPolicy(root: string): ToolPolicy {
  return (toolName, input) => {
    const read = readsInside(root, toolName, input);
    if (read) return read;
    if (EDIT_TOOLS.has(toolName)) {
      return inside(root, pathOf(input)) ? { allow: true } : { allow: false, reason: 'Only files inside this project can be changed.' };
    }
    return { allow: false, reason: 'Only file edits are allowed in this step.' };
  };
}

/** Reviewing: read, and run read-only or test commands; no edits. */
export function reviewPolicy(root: string, reviewCommands: string[]): ToolPolicy {
  const allowed = [...READ_ONLY_COMMANDS, ...reviewCommands];
  return (toolName, input) => {
    const read = readsInside(root, toolName, input);
    if (read) return read;
    if (toolName === 'Bash') {
      const command = (input as { command?: unknown })?.command;
      return commandAllowed(command, allowed)
        ? { allow: true }
        : { allow: false, reason: `Only these commands can run during review: ${allowed.join(', ')}. No chaining or pipes.` };
    }
    return { allow: false, reason: "Review doesn't change files. Put what needs fixing in your notes." };
  };
}
