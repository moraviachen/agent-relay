import type { SessionStatus } from '@relay/protocol';
import styles from './StatusDot.module.css';

export const STATUS_LABEL: Record<SessionStatus, string> = {
  starting: 'Starting',
  idle: 'Ready',
  running: 'Working',
  awaiting_input: 'Needs you',
  error: 'Error',
  stopped: 'Stopped',
};

export function StatusDot({ status, withLabel = false }: { status: SessionStatus; withLabel?: boolean }) {
  return (
    <span className={styles.wrap} data-status={status}>
      <span className={styles.dot} aria-hidden />
      {withLabel ? <span className={styles.label}>{STATUS_LABEL[status]}</span> : (
        <span className="visually-hidden">{STATUS_LABEL[status]}</span>
      )}
    </span>
  );
}
