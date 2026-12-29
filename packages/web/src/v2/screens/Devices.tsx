import type { ConnectRequestView, DeviceView, PairingCodeView } from '@relay/protocol/v2';
import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { relativeTime } from '../../lib/time';
import { useStore } from '../store';
import styles from '../v2.module.css';
import { CopyBlock } from './CopyBlock';

export function Devices({ onEnterCode }: { onEnterCode: () => void }) {
  const { client } = useStore();
  const [devices, setDevices] = useState<DeviceView[]>();
  const [waiting, setWaiting] = useState<ConnectRequestView[]>([]);
  const [code, setCode] = useState<PairingCodeView>();
  const [error, setError] = useState<string>();

  const refresh = () => {
    client.devices().then(setDevices, (e: Error) => setError(e.message));
    client.connectRequests().then(setWaiting, () => undefined);
  };
  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 5_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <div className={styles.toolbar}>
        <h1 className={styles.title}>Macs</h1>
        <Button variant="primary" onClick={onEnterCode}>
          Enter a code
        </Button>
      </div>
      {error && <p className={styles.error}>{error}</p>}

      {waiting.length > 0 && (
        <section>
          <h2 className={styles.sectionTitle}>Waiting to connect</h2>
          <ul className={styles.list}>
            {waiting.map((request) => (
              <li key={request.id} className={styles.deviceRow}>
                <span className={styles.grow}>
                  <strong>{request.name}</strong>
                  <span className={styles.muted}>
                    {request.os ? ` · ${request.os}` : ''} · asked {relativeTime(new Date(request.createdAt).toISOString())}
                  </span>
                </span>
                <Button size="s" variant="primary" onClick={onEnterCode}>
                  Enter its code
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2 className={styles.sectionTitle}>Paired</h2>
        {devices?.length === 0 && <p className={styles.muted}>No machine yet. Connect one below.</p>}
        <ul className={styles.list}>
          {devices?.map((device) => (
            <li key={device.id} className={styles.deviceRow}>
              <span className={styles.liveDot} data-live={device.online} />
              <span className={styles.grow}>
                <strong>{device.name}</strong>
                <span className={styles.muted}>
                  {device.revokedAt
                    ? ' · revoked'
                    : device.online
                      ? ' · online'
                      : device.lastSeenAt
                        ? ` · seen ${relativeTime(new Date(device.lastSeenAt).toISOString())}`
                        : ' · never connected'}
                </span>
              </span>
              {!device.revokedAt && (
                <Button
                  size="s"
                  variant="danger"
                  onClick={async () => {
                    if (!confirm(`Revoke ${device.name}? It will be disconnected and must connect again.`)) return;
                    await client.revoke(device.id).catch((e: Error) => setError(e.message));
                    refresh();
                  }}
                >
                  Revoke
                </Button>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section className={`${styles.card} ${styles.spaced}`}>
        <h2 className={styles.cardTitle}>Connect a machine</h2>
        <p className={styles.muted}>In the agent-relay folder on the machine, run:</p>
        <CopyBlock text={`npm run daemon -- connect ${location.origin}`} />
        <p className={styles.muted}>
          It opens this app with its code filled in, or shows the code for you to enter here. Then you allow it.
        </p>
        <div className={styles.secondaryActions}>
          <Button size="s" variant="ghost" onClick={() => client.pairingCode().then(setCode, (e: Error) => setError(e.message))}>
            Use a pairing code instead
          </Button>
        </div>
        {code && (
          <>
            <p className={styles.code}>{code.code}</p>
            <p className={styles.muted}>
              Works once, until {new Date(code.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. On the
              machine, run:
            </p>
            <CopyBlock text={`npm run daemon -- pair ${location.origin} ${code.code}`} />
          </>
        )}
      </section>
    </>
  );
}
