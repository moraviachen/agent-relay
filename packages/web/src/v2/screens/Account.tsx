import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { relativeTime } from '../../lib/time';
import type { SessionView } from '../api';
import { useStore } from '../store';
import styles from '../v2.module.css';

const ago = (ms: number) => relativeTime(new Date(ms).toISOString());

/** Your sign-ins: see where you're signed in, end any of them, or all at once. */
export function AccountScreen({ login, onSignedOut }: { login: string; onSignedOut: () => void }) {
  const { client } = useStore();
  const [sessions, setSessions] = useState<SessionView[]>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();

  const load = useCallback(() => client.sessions().then(setSessions, (e: Error) => setError(e.message)), [client]);
  useEffect(() => void load(), [load]);

  const act = async (action: () => Promise<unknown>, done: string, signsMeOut = false) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      if (signsMeOut) return onSignedOut();
      setMessage(done);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const others = sessions?.filter((s) => !s.current) ?? [];

  return (
    <article className={styles.stack}>
      <h1 className={styles.title}>Account</h1>
      <p className={styles.muted}>Signed in with GitHub as {login}.</p>
      {error && <p className={styles.error}>{error}</p>}
      {message && <p className={styles.muted}>{message}</p>}

      <section>
        <h2 className={styles.sectionTitle}>Where you're signed in</h2>
        <ul className={styles.list}>
          {sessions?.map((session) => (
            <li key={session.id} className={styles.deviceRow}>
              <span className={styles.grow}>
                <strong>{session.browser}</strong>
                {session.current && <span className={styles.badge}>This browser</span>}
                <span className={styles.muted}>
                  {' '}
                  · signed in {ago(session.createdAt)} · last used {ago(session.lastSeenAt)}
                </span>
              </span>
              {!session.current && (
                <Button size="s" variant="danger" disabled={busy} onClick={() => void act(() => client.endSession(session.id), 'Signed out.')}>
                  Sign out
                </Button>
              )}
            </li>
          ))}
        </ul>
        {sessions?.length === 0 && <p className={styles.muted}>This browser uses the dev token, not a sign-in.</p>}
      </section>

      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Don't recognise one?</h2>
        <p className={styles.muted}>
          Sign it out, then change your GitHub password and check GitHub's own sessions. If a machine may be affected, revoke it in Macs.
        </p>
        <Button
          disabled={busy || others.length === 0}
          onClick={() => void act(() => client.signOutEverywhere(true), 'Signed out everywhere else.')}
        >
          Sign out everywhere else{others.length ? ` (${others.length})` : ''}
        </Button>
        <Button
          variant="danger"
          disabled={busy}
          onClick={() => {
            if (confirm('Sign out of every browser, this one too?')) void act(() => client.signOutEverywhere(false), '', true);
          }}
        >
          Sign out everywhere
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => void act(() => client.signOut(), '', true)}>
          Sign out of this browser
        </Button>
      </section>
    </article>
  );
}
