import { useLayoutEffect, useRef } from 'react';
import type { TranscriptItem } from '@relay/protocol';
import { renderers } from './items';
import styles from './Transcript.module.css';

/** Scrollable message list that sticks to the bottom while you're at the bottom. */
export function Transcript({ items }: { items: TranscriptItem[] }) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [items]);

  return (
    <div
      ref={scroller}
      className={styles.scroller}
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      <ol className={styles.list} aria-live="polite">
        {items.length === 0 && <li className={styles.empty}>Send an instruction to get started.</li>}
        {items.map((item) => {
          const Renderer = renderers[item.kind] as (props: { item: TranscriptItem }) => JSX.Element | null;
          return (
            <li key={item.id} className={styles.row} data-kind={item.kind}>
              <Renderer item={item} />
            </li>
          );
        })}
      </ol>
    </div>
  );
}
