import type { DelegationItem, DelegationStatus } from '@relay/protocol';
import { formatTokens } from '../../../lib/format';
import { useRelay, useSelectedSession } from '../../../state/hooks';
import styles from './DelegationCard.module.css';

const STATUS_LABEL: Record<DelegationStatus, string> = {
  running: 'Working',
  awaiting_input: 'Needs you',
  done: 'Done',
  error: 'Failed',
  cancelled: 'Cancelled',
};

/** Claude handed a task to a worker (e.g. the local model). Tap through to watch it. */
export function DelegationCard({ item }: { item: DelegationItem }) {
  const [, select] = useSelectedSession();
  const { state } = useRelay();
  const worker = state.sessions[item.workerSessionId];
  const tokens = worker ? worker.usage.inputTokens + worker.usage.outputTokens : 0;

  return (
    <article className={styles.card} data-status={item.status}>
      <header className={styles.header}>
        <span className={styles.chip}>Delegated</span>
        <span className={styles.worker}>{item.workerLabel}</span>
        <span className={styles.status}>
          {STATUS_LABEL[item.status]}
          {item.round > 1 && ` · round ${item.round}`}
        </span>
      </header>

      <details className={styles.task}>
        <summary>{item.task}</summary>
        <p>{item.task}</p>
      </details>

      {item.filesChanged.length > 0 && (
        <ul className={styles.files} aria-label="Files changed">
          {item.filesChanged.map((file) => (
            <li key={file}>{file}</li>
          ))}
        </ul>
      )}

      {item.result && <p className={styles.result}>{item.result}</p>}

      <footer className={styles.footer}>
        <span className={styles.meta}>{tokens > 0 && `${formatTokens(tokens)} local tokens`}</span>
        <button className={styles.open} onClick={() => select(item.workerSessionId)} disabled={!worker}>
          {item.status === 'awaiting_input' ? 'Review in worker →' : 'Open worker →'}
        </button>
      </footer>
    </article>
  );
}
