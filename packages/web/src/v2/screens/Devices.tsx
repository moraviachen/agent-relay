import type { DeviceView, PairingCodeView } from '@relay/protocol/v2';
import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { relativeTime } from '../../lib/time';
import { useStore } from '../store';
import styles from '../v2.module.css';
import { CopyBlock } from './CopyBlock';

export function Devices() {
  const { client } = useStore();
  const [devices, setDevices] = useState<DeviceView[]>();
  const [code, setCode] = useState<PairingCodeView>();
  const [error, setError] = useState<string>();

  const refresh = () => client.devices().then(setDevices, (e: Error) => setError(e.message));
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(refresh, 10_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <div className={styles.toolbar}>
        <h1 className={styles.title}>Macs</h1>
        <Button variant="primary" onClick={() => client.pairingCode().then(setCode, (e: Error) => setError(e.message))}>
          Pair a Mac
        </Button>
      </div>
      {error && <p className={styles.error}>{error}</p>}
      {code && (
        <div className={styles.card}>
          <h2 className={styles.cardTitle}>Pairing code</h2>
          <p className={styles.code}>{code.code}</p>
          <p className={styles.muted}>Works once, until {new Date(code.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. On the Mac, in agent-relay, run:</p>
          <CopyBlock text={`npm run daemon -- pair ${location.origin} ${code.code}`} />
        </div>
      )}
      {devices?.length === 0 && <p className={styles.empty}>No Mac is paired yet.</p>}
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
                  if (!confirm(`Revoke ${device.name}? It will be disconnected and must be paired again.`)) return;
                  await client.revoke(device.id).catch((e: Error) => setError(e.message));
                  void refresh();
                }}
              >
                Revoke
              </Button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}
