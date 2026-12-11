import { useState } from 'react';
import type { ApprovalItem } from '@relay/protocol';
import { shortPath } from '../../lib/time';
import { useRelay, useSession } from '../../state/hooks';
import { StatusDot } from '../ui/StatusDot';
import { ApprovalCard } from './ApprovalCard';
import { Composer } from './Composer';
import { SessionContextBar } from './SessionContextBar';
import { Transcript } from './Transcript';
import styles from './ChatView.module.css';

export function ChatView({ sessionId, onBack }: { sessionId: string; onBack(): void }) {
  const { client } = useRelay();
  const { session, transcript } = useSession(sessionId);
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (!session) {
    return <div className={styles.loading}>Loading…</div>;
  }

  const pending = (transcript?.items ?? []).filter(
    (item): item is ApprovalItem => item.kind === 'approval' && item.status === 'pending',
  );
  const busy = session.status === 'running' || session.status === 'starting' || session.status === 'awaiting_input';

  return (
    <section className={styles.view} aria-label={session.title}>
      <header className={styles.header}>
        <button className={styles.back} onClick={onBack} aria-label="Back to sessions">
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden>
            <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <div className={styles.heading}>
          <h2>{session.title}</h2>
          <div className={styles.meta}>
            <StatusDot status={session.status} withLabel />
            <span className={styles.path}>{shortPath(session.workdir)}</span>
          </div>
        </div>
        {busy ? (
          <button className={styles.action} onClick={() => void client.interrupt(sessionId)}>
            Stop
          </button>
        ) : (
          <button
            className={styles.action}
            data-danger={confirmDelete || undefined}
            onBlur={() => setConfirmDelete(false)}
            onClick={() => {
              if (!confirmDelete) return setConfirmDelete(true);
              void client.deleteSession(sessionId).then(onBack);
            }}
          >
            {confirmDelete ? 'Tap to delete' : 'Delete'}
          </button>
        )}
      </header>

      <SessionContextBar session={session} />

      <Transcript items={transcript?.items ?? []} />

      <div className={styles.dock}>
        {pending.map((item) => (
          <ApprovalCard key={item.id} sessionId={sessionId} item={item} />
        ))}
        <Composer sessionId={sessionId} status={session.status} />
      </div>
    </section>
  );
}
