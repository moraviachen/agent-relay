/** Checks that an Ollama server is reachable and has `model` pulled. */
export async function checkOllamaModel(
  baseUrl: string,
  model: string,
): Promise<{ available: boolean; reason?: string }> {
  try {
    const response = await fetch(new URL('/api/tags', baseUrl), { signal: AbortSignal.timeout(2000) });
    if (!response.ok) return { available: false, reason: `Ollama answered HTTP ${response.status}` };
    const body = (await response.json()) as { models?: Array<{ name?: string; model?: string }> };
    const names = new Set((body.models ?? []).flatMap((m) => [m.name, m.model]).filter(Boolean));
    const wanted = model.includes(':') ? [model] : [model, `${model}:latest`];
    if (!wanted.some((name) => names.has(name))) {
      return { available: false, reason: `Model "${model}" not pulled. Run: ollama pull ${model}` };
    }
    return { available: true };
  } catch {
    return { available: false, reason: 'Ollama is not running. Run: brew services start ollama' };
  }
}
