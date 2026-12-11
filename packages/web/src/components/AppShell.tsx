import { useEffect, useState } from 'react';
import { useRelay, useSelectedSession, useSessions, useView } from '../state/hooks';
import { ChatView } from './chat/ChatView';
import { ConnectionBanner } from './ConnectionBanner';
import { NewSessionSheet } from './sessions/NewSessionSheet';
import { SessionList } from './sessions/SessionList';
import { LimitBanner } from './usage/LimitBanner';
import { UsagePage } from './usage/UsagePage';
import styles from './AppShell.module.css';

/**
 * Two-pane layout on wide screens; list -> chat navigation on phones.
 * The pane shown on narrow screens is driven purely by CSS via `data-view`.
 */
export function AppShell({ onSignOut }: { onSignOut(): void }) {
  const { connection, info } = useRelay();
  const sessions = useSessions();
  const [selectedId, select] = useSelectedSession();
  const [view, openView] = useView();
  const [creating, setCreating] = useState(false);

  // Badge the tab/app title with how many approvals are waiting.
  const waiting = sessions.reduce((sum, s) => sum + s.pendingApprovals, 0);
  useEffect(() => {
    document.title = waiting > 0 ? `(${waiting}) Agent Relay` : 'Agent Relay';
  }, [waiting]);

  return (
    <div className={styles.shell} data-view={selectedId || view ? 'chat' : 'list'}>
      <aside className={styles.sidebar}>
        <header className={styles.sidebarHeader}>
          <div>
            <h1 className={styles.title}>Agent Relay</h1>
            <div className={styles.host}>{info?.hostname ?? 'Connecting…'}</div>
          </div>
          <div className={styles.headerActions}>
          <button
            className={styles.ghostIcon}
            onClick={() => openView('usage')}
            aria-label="Usage"
            aria-current={view === 'usage' ? 'page' : undefined}
          >
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden>
              <path d="M5 20V12M12 20V5M19 20v-5" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
            </svg>
          </button>
          <button className={styles.iconButton} onClick={() => setCreating(true)} aria-label="New session">
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden>
              <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
            </svg>
          </button>
          </div>
        </header>
        <ConnectionBanner state={connection} />
        <LimitBanner onOpen={() => openView('usage')} />
        <SessionList sessions={sessions} selectedId={selectedId} onSelect={select} onNew={() => setCreating(true)} />
        <footer className={styles.sidebarFooter}>
          <button className={styles.link} onClick={onSignOut}>
            Unpair this device
          </button>
        </footer>
      </aside>

      <main className={styles.main}>
        {view === 'usage' ? (
          <UsagePage onBack={() => openView(undefined)} />
        ) : selectedId ? (
          <ChatView key={selectedId} sessionId={selectedId} onBack={() => select(undefined)} />
        ) : (
          <div className={styles.empty}>
            <p>Pick a session, or start a new one.</p>
          </div>
        )}
      </main>

      {creating && (
        <NewSessionSheet
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            select(id);
          }}
        />
      )}
    </div>
  );
}
