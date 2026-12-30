import type { RelayEventV2 } from '@relay/protocol/v2';
import { readSse } from '../api/eventStream';
import type { V2Client } from './api';

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'unauthorized';

/**
 * Follows GET /api/events. The first connection starts at "now" (the app
 * loads snapshots itself); reconnects resume after the last event seen, so a
 * phone that slept misses nothing. Reconnects at once when the tab is shown
 * again, because a suspended tab's socket is often dead without knowing it.
 */
export function followEvents(
  client: V2Client,
  handlers: { onEvent(event: RelayEventV2): void; onOpen(): void; onState(state: ConnectionState): void },
): () => void {
  let closed = false;
  let attempt = 0;
  let lastSeq: number | undefined;
  let controller: AbortController | undefined;
  let retry: number | undefined;

  const run = async () => {
    controller = new AbortController();
    handlers.onState(attempt === 0 ? 'connecting' : 'reconnecting');
    try {
      const after = lastSeq === undefined ? 'now' : String(lastSeq);
      const response = await client.fetch(`/api/events?after=${after}`, { signal: controller.signal, headers: { accept: 'text/event-stream' } });
      if (response.status === 401) return handlers.onState('unauthorized');
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      attempt = 0;
      handlers.onState('open');
      handlers.onOpen();
      await readSse(response.body, (data) => {
        const event = JSON.parse(data) as RelayEventV2;
        // Progress is live only and never moves the resume point.
        if (event.type !== 'chat.message.progress') lastSeq = event.seq;
        handlers.onEvent(event);
      });
      throw new Error('stream ended');
    } catch {
      if (closed) return;
      attempt += 1;
      handlers.onState('reconnecting');
      retry = window.setTimeout(run, Math.min(15_000, 500 * 2 ** Math.min(attempt, 5)));
    }
  };

  const onVisible = () => {
    if (document.visibilityState !== 'visible' || closed) return;
    controller?.abort();
    window.clearTimeout(retry);
    attempt = Math.max(attempt, 1);
    void run();
  };
  document.addEventListener('visibilitychange', onVisible);
  void run();
  return () => {
    closed = true;
    document.removeEventListener('visibilitychange', onVisible);
    window.clearTimeout(retry);
    controller?.abort();
  };
}
