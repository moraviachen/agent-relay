/**
 * One way of running Claude Code. Profiles share the same CLI and UI; they
 * differ in which model answers (Anthropic's Claude, or a local model served
 * by Ollama's Anthropic-compatible API) and in what the agent may do.
 */
export interface AgentProfile {
  /** Stable id stored with sessions. Don't rename once used. */
  id: string;
  label: string;
  description?: string;
  /** CLI to run. */
  command: string;
  /** Passed as --model, e.g. "gpt-oss:20b". Omit to use Claude Code's default. */
  model?: string;
  /** Claude Code permission mode: default | acceptEdits | plan | bypassPermissions */
  permissionMode: string;
  /** Tools the agent may never use, e.g. ["Bash"] for a sandboxed worker. */
  disallowedTools?: string[];
  /** Extra environment for this profile only, e.g. ANTHROPIC_BASE_URL. */
  env?: Record<string, string>;
  extraArgs?: string[];
  /** If set, check this Ollama server is up and has `model` pulled. */
  ollamaUrl?: string;
}

export function defaultAgents(claude?: { command?: string; permissionMode?: string; extraArgs?: string[] }): AgentProfile[] {
  return [
    {
      id: 'claude-code', // historical id; existing sessions reference it
      label: 'Claude',
      description: 'Claude Code with Anthropic models',
      command: claude?.command ?? 'claude',
      permissionMode: claude?.permissionMode ?? 'default',
      extraArgs: claude?.extraArgs ?? [],
    },
    {
      id: 'local',
      label: 'Local · gpt-oss:20b',
      description: 'Claude Code on a local Ollama model (free, slower)',
      command: claude?.command ?? 'claude',
      model: 'gpt-oss:20b',
      // Workers edit files freely inside the session folder but can't run shell commands.
      permissionMode: 'acceptEdits',
      disallowedTools: ['Bash', 'WebFetch', 'WebSearch'],
      env: {
        ANTHROPIC_BASE_URL: 'http://localhost:11434',
        ANTHROPIC_AUTH_TOKEN: 'ollama',
        ANTHROPIC_API_KEY: '',
      },
      ollamaUrl: 'http://localhost:11434',
    },
  ];
}
