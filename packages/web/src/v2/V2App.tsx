import { useCallback, useEffect, useState } from 'react';
import { devToken, loadAuthConfig, type AuthConfig } from './api';
import { pendingConnect } from './connect';
import { ConnectScreen } from './screens/Connect';
import { MachineScreen } from './screens/Machine';
import { AccountScreen } from './screens/Account';
import { ChatScreen } from './screens/Chat';
import { ChatList } from './screens/Chats';
import { dismissedNotices, noticesToShow, type Notice } from './notices';
import { Devices } from './screens/Devices';
import { JobDetailScreen } from './screens/JobDetail';
import { JobList } from './screens/JobList';
import { SignIn } from './screens/SignIn';
import { useRoute, useStore, V2Provider } from './store';
import styles from './v2.module.css';

type Gate = { status: 'checking' } | { status: 'signed-out'; config: AuthConfig; error?: string } | { status: 'signed-in'; login: string };

/** The v2 app: sign in, then jobs, plan review, approvals and devices. */
export function V2App() {
  const [gate, setGate] = useState<Gate>({ status: 'checking' });

  const check = useCallback(async () => {
    const config = await loadAuthConfig().catch(() => ({ github: false, devToken: true }));
    const headers: HeadersInit = devToken.load() ? { authorization: `Bearer ${devToken.load()}` } : {};
    const me = await fetch('/api/me', { headers, credentials: 'same-origin' }).catch(() => undefined);
    if (me?.ok) {
      const { login } = (await me.json()) as { login: string };
      setGate({ status: 'signed-in', login });
    } else {
      if (devToken.load()) devToken.clear();
      // Opened from a connecting machine's link: keep its code through the sign-in.
      const code = new URLSearchParams(location.search).get('connect');
      if (code) pendingConnect.save(code);
      setGate({ status: 'signed-out', config, error: new URLSearchParams(location.search).get('error') ?? undefined });
    }
  }, []);

  useEffect(() => void check(), [check]);
  const signedOut = useCallback(() => void check(), [check]);

  if (gate.status === 'checking') return <div className={styles.center}>Loading…</div>;
  if (gate.status === 'signed-out') {
    return (
      <SignIn
        config={gate.config}
        error={gate.error}
        onToken={(token) => {
          devToken.save(token);
          void check();
        }}
      />
    );
  }
  return (
    <V2Provider onUnauthorized={signedOut}>
      <Shell login={gate.login} onSignedOut={signedOut} />
    </V2Provider>
  );
}

function Shell({ login, onSignedOut }: { login: string; onSignedOut: () => void }) {
  const { state, client } = useStore();
  const [route, navigate] = useRoute();
  const live = state.connection === 'open';

  // Back from signing in with a code from a machine's link: go straight to it.
  useEffect(() => {
    const code = pendingConnect.take();
    if (code && route.name !== 'connect') navigate({ name: 'connect', code });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className={styles.app}>
      <header className={styles.header}>
        <button className={styles.brand} onClick={() => navigate({ name: 'jobs' })}>
          <span className={styles.liveDot} data-live={live} aria-label={live ? 'Connected' : 'Reconnecting'} />
          Relay
        </button>
        <nav className={styles.nav}>
          <button data-active={route.name === 'jobs' || route.name === 'job'} onClick={() => navigate({ name: 'jobs' })}>
            Jobs
          </button>
          <button data-active={route.name === 'chats' || route.name === 'chat'} onClick={() => navigate({ name: 'chats' })}>
            Chats
          </button>
          <button data-active={route.name === 'devices' || route.name === 'device' || route.name === 'connect'} onClick={() => navigate({ name: 'devices' })}>
            Macs
          </button>
          <button data-active={route.name === 'account'} title={`Signed in as ${login}`} onClick={() => navigate({ name: 'account' })}>
            Account
          </button>
        </nav>
      </header>
      {!live && <div className={styles.banner}>{state.connection === 'connecting' ? 'Connecting…' : 'Reconnecting…'}</div>}
      <SecurityBanner onReview={() => navigate({ name: 'account' })} />
      <main className={styles.main}>
        {route.name === 'jobs' && <JobList onOpen={(id) => navigate({ name: 'job', id })} />}
        {route.name === 'job' && <JobDetailScreen id={route.id} onBack={() => navigate({ name: 'jobs' })} />}
        {route.name === 'devices' && (
          <Devices onEnterCode={() => navigate({ name: 'connect' })} onOpen={(id) => navigate({ name: 'device', id })} />
        )}
        {route.name === 'account' && <AccountScreen login={login} onSignedOut={onSignedOut} />}
        {route.name === 'chats' && <ChatList onOpen={(id) => navigate({ name: 'chat', id })} />}
        {route.name === 'chat' && <ChatScreen id={route.id} onBack={() => navigate({ name: 'chats' })} />}
        {route.name === 'device' && <MachineScreen id={route.id} onBack={() => navigate({ name: 'devices' })} />}
        {route.name === 'connect' && <ConnectScreen initialCode={route.code} onDone={() => navigate({ name: 'devices' })} />}
      </main>
    </div>
  );
}

/** "Was this you?": the newest sign-in or job from another browser you haven't confirmed. */
function SecurityBanner({ onReview }: { onReview: () => void }) {
  const { client } = useStore();
  const [notices, setNotices] = useState<Notice[]>([]);

  useEffect(() => {
    const load = () =>
      client.notices().then(
        (found) => setNotices(noticesToShow(found, dismissedNotices.load())),
        () => undefined,
      );
    void load();
    const timer = window.setInterval(load, 60_000);
    return () => window.clearInterval(timer);
  }, [client]);

  const notice = notices[0];
  if (!notice) return null;
  return (
    <div className={styles.securityBanner} role="alert">
      <span>
        {notice.text} Not you?
        {notices.length > 1 && <span className={styles.muted}> ({notices.length - 1} more)</span>}
      </span>
      <span className={styles.securityActions}>
        <button onClick={onReview}>Review sign-ins</button>
        <button
          onClick={() => {
            dismissedNotices.add([notice.key]);
            setNotices((all) => all.slice(1));
          }}
        >
          It was me
        </button>
      </span>
    </div>
  );
}
