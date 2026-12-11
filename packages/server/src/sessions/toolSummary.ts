/**
 * One-line, human-readable summary of a tool call for list rows and approval
 * cards. Add a case when a backend introduces a tool worth special-casing.
 */
export function summarizeTool(toolName: string, input: unknown): string {
  const value = (input ?? {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const field = value[key];
      if (typeof field === 'string' && field.trim()) return field.trim();
    }
    return undefined;
  };

  const summary =
    pick('command') ?? // Bash
    pick('file_path', 'path', 'notebook_path') ?? // Read / Edit / Write
    pick('pattern') ?? // Grep / Glob
    pick('url') ?? // WebFetch
    pick('query') ?? // WebSearch
    pick('description', 'prompt'); // Task / agents

  if (summary) return truncate(summary.split('\n')[0] ?? summary, 160);
  const json = JSON.stringify(input);
  return json && json !== '{}' ? truncate(json, 160) : toolName;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
