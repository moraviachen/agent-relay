import type { RelayEnvelope, RelayEvent } from '@relay/protocol';

type Listener = (envelope: RelayEnvelope) => void;

/** In-process pub/sub that stamps every event with a sequence number. */
export class EventHub {
  private seq = 0;
  private readonly listeners = new Set<Listener>();

  publish(event: RelayEvent): void {
    const envelope = { ...event, seq: ++this.seq } as RelayEnvelope;
    for (const listener of this.listeners) listener(envelope);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }
}
