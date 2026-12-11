import { randomUUID } from 'node:crypto';
import type { AutoAllowRule, RememberScope } from '@relay/protocol';

/** Shell syntax that can chain or redirect, e.g. `npm test && rm -rf ~`. */
const SHELL_META = /[;&|`<>\n]|\$\(/;

/** The program a simple Bash command runs, or undefined if the command chains/redirects. */
export function simpleProgram(command: unknown): string | undefined {
  if (typeof command !== 'string') return undefined;
  const trimmed = command.trim();
  if (!trimmed || SHELL_META.test(trimmed)) return undefined;
  return trimmed.split(/\s+/)[0];
}

/**
 * Build a rule from an approved request. "command" only narrows Bash: other
 * tools (and Bash commands with chaining) fall back to a whole-tool rule.
 */
export function ruleFor(toolName: string, input: unknown, scope: RememberScope): AutoAllowRule {
  if (scope === 'command' && toolName === 'Bash') {
    const program = simpleProgram((input as { command?: unknown } | undefined)?.command);
    if (program) return { id: randomUUID(), toolName, commandPrefix: program, label: `Bash: ${program} …` };
  }
  return { id: randomUUID(), toolName, label: `All ${toolName}` };
}

export function matchesRule(rule: AutoAllowRule, toolName: string, input: unknown): boolean {
  if (rule.toolName !== toolName) return false;
  if (!rule.commandPrefix) return true;
  return simpleProgram((input as { command?: unknown } | undefined)?.command) === rule.commandPrefix;
}

export function sameRule(a: AutoAllowRule, b: AutoAllowRule): boolean {
  return a.toolName === b.toolName && a.commandPrefix === b.commandPrefix;
}
