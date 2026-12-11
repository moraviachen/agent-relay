import type { RelayEnvelope } from '@relay/protocol';
import type { RelayClient } from './client';

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'unauthorized';

interface Handlers {
  onEvent(event: RelayEnvelope): void;
  /** Called on every successful (re)connect: refetch snapshots here. */
  onOpen(): void;
  onState(state: ConnectionState): void;
}

/**
 * Subscribes to GET /api/events with fetch() streaming (EventSource can't send
 * an Authorization header). Reconnects with capped exponential backoff and
 * reconnects immediately when the page becomes visible again (phones suspend
 * background tabs).
 */
export function connectEventStream(client: RelayClient, handlers: Handlers): () => void {
  let closed = false;
  let attempt = 0;
  let controller: AbortController | undefined;
  let retryTimer: number | undefined;

  const run = async () => {
    controller = new AbortController();
    handlers.onState(attempt === 0 ? 'connecting' : 'reconnecting');
    try {
      const response = await client.fetch('/api/events', {
        signal: controller.signal,
        headers: { Accept: 'text/event-stream' },
      });
      if (response.status === 401) {
        handlers.onState('unauthorized');
        return; // Don't retry with a bad token.
      }
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);

      attempt = 0;
      handlers.onState('open');
      handlers.onOpen();
      await readSse(response.body, (data) => handlers.onEvent(JSON.parse(data) as RelayEnvelope));
      throw new Error('stream ended');
    } catch {
      if (closed) return;
      attempt += 1;
      handlers.onState('reconnecting');
      const delay = Math.min(15_000, 500 * 2 ** Math.min(attempt, 5));
      retryTimer = window.setTimeout(run, delay);
    }
  };

  const onVisible = () => {
    if (document.visibilityState !== 'visible' || closed) return;
    // A suspended phone tab often has a dead socket that hasn't errored yet.
    controller?.abort();
    window.clearTimeout(retryTimer);
    attempt = Math.max(attempt, 1);
    void run();
  };

  document.addEventListener('visibilitychange', onVisible);
  void run();

  return () => {
    closed = true;
    document.removeEventListener('visibilitychange', onVisible);
    window.clearTimeout(retryTimer);
    controller?.abort();
  };
}

/** Minimal SSE parser: yields the `data:` payload of each event. */
export async function readSse(body: ReadableStream<Uint8Array>, onData: (data: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let boundary: number;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) onData(data);
    }
  }
}
