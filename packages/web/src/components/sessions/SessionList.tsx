import type { SessionSummary } from '@relay/protocol';
import { relativeTime, shortPath } from '../../lib/time';
import { Button } from '../ui/Button';
import { StatusDot } from '../ui/StatusDot';
import styles from './SessionList.module.css';

interface Props {
  sessions: SessionSummary[];
  selectedId: string | undefined;
  onSelect(id: string): void;
  onNew(): void;
}

export function SessionList({ sessions, selectedId, onSelect, onNew }: Props) {
  if (sessions.length === 0) {
    return (
      <div className={styles.empty}>
        <p>No sessions yet.</p>
        <Button variant="primary" onClick={onNew}>
          Start a session
        </Button>
      </div>
    );
  }

  return (
    <ul className={styles.list}>
      {sessions.map((session) => (
        <li key={session.id}>
          <button
            className={styles.row}
            data-worker={session.parentId ? true : undefined}
            aria-current={session.id === selectedId ? 'true' : undefined}
            onClick={() => onSelect(session.id)}
          >
            <div className={styles.top}>
              <StatusDot status={session.status} />
              <span className={styles.title}>{session.title}</span>
              {session.backendIsLocal && !session.parentId && <span className={styles.tag}>Local</span>}
              <time className={styles.time} dateTime={session.updatedAt}>
                {relativeTime(session.updatedAt)}
              </time>
            </div>
            <div className={styles.preview}>{session.preview || shortPath(session.workdir)}</div>
            {session.pendingApprovals > 0 && (
              <div className={styles.badge}>
                {session.pendingApprovals === 1 ? '1 approval waiting' : `${session.pendingApprovals} approvals waiting`}
              </div>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}
