import type { ConnectRequestView } from '@relay/protocol/v2';
import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { relativeTime } from '../../lib/time';
import { formatConnectCode, isCompleteConnectCode } from '../connect';
import { useStore } from '../store';
import styles from '../v2.module.css';

const ARCH: Record<string, string> = { arm64: 'Apple Silicon or ARM', x64: 'Intel or AMD' };

/**
 * Allowing a machine that ran `npm run daemon -- connect`: find its request by
 * the code it shows, check it's yours, allow or deny.
 */
export function ConnectScreen({ initialCode, onDone }: { initialCode?: string; onDone: () => void }) {
  const { client } = useStore();
  const [code, setCode] = useState(formatConnectCode(initialCode ?? ''));
  const [request, setRequest] = useState<ConnectRequestView>();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const lookup = useCallback(
    async (value: string) => {
      setBusy(true);
      setError(undefined);
      try {
        const found = await client.lookupConnect(value);
        setRequest(found);
        setName(found.name);
      } catch (e) {
        setRequest(undefined);
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (initialCode && isCompleteConnectCode(formatConnectCode(initialCode))) void lookup(formatConnectCode(initialCode));
  }, [initialCode, lookup]);

  const decide = async (allow: boolean) => {
    if (!request) return;
    setBusy(true);
    setError(undefined);
    try {
      const rename = name.trim() && name.trim() !== request.name ? name.trim() : undefined;
      setRequest(allow ? await client.approveConnect(request.id, rename) : await client.denyConnect(request.id));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className={styles.stack}>
      <button className={styles.back} onClick={onDone}>
        ‹ Macs
      </button>
      <h1 className={styles.title}>Connect a machine</h1>

      {!request && (
        <form
          className={styles.stack}
          onSubmit={(event) => {
            event.preventDefault();
            if (isCompleteConnectCode(code)) void lookup(code);
          }}
        >
          <p className={styles.muted}>
            Enter the code your machine shows after <code>npm run daemon -- connect</code>.
          </p>
          <input
            className={`${styles.input} ${styles.codeInput}`}
            value={code}
            onChange={(event) => setCode(formatConnectCode(event.target.value))}
            placeholder="K7QM-2XPA"
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            inputMode="text"
            aria-label="Code shown on the machine"
          />
          <Button type="submit" variant="primary" disabled={busy || !isCompleteConnectCode(code)}>
            {busy ? 'Looking…' : 'Find the machine'}
          </Button>
        </form>
      )}

      {error && <p className={styles.error}>{error}</p>}

      {request?.status === 'pending' && (
        <div className={styles.attentionCard}>
          <h2 className={styles.cardTitle}>“{request.name}” wants to connect</h2>
          <p className={styles.muted}>
            {[request.os, request.arch && (ARCH[request.arch] ?? request.arch)].filter(Boolean).join(' · ')}
            {' · asked '}
            {relativeTime(new Date(request.createdAt).toISOString())}
          </p>
          <p>
            Only allow this if the machine shows <strong className={styles.inlineCode}>{code}</strong>. Once allowed, it can run
            jobs you start.
          </p>
          <label className={styles.label}>
            Name in Macs
            <input className={styles.input} value={name} onChange={(event) => setName(event.target.value)} maxLength={100} />
          </label>
          <div className={styles.actions}>
            <Button variant="danger" disabled={busy} onClick={() => void decide(false)}>
              Deny
            </Button>
            <Button variant="primary" disabled={busy || !name.trim()} onClick={() => void decide(true)}>
              Allow
            </Button>
          </div>
        </div>
      )}

      {request?.status === 'approved' && (
        <div className={styles.card}>
          <h2 className={styles.cardTitle}>Connected</h2>
          <p className={styles.muted}>
            The machine finishes setting up on its own and shows as online in Macs within a few seconds.
          </p>
          <Button variant="primary" onClick={onDone}>
            Go to Macs
          </Button>
        </div>
      )}

      {request?.status === 'denied' && (
        <div className={styles.card}>
          <h2 className={styles.cardTitle}>Denied</h2>
          <p className={styles.muted}>The machine was told no. Nothing was added.</p>
          <Button onClick={onDone}>Back to Macs</Button>
        </div>
      )}

      {request?.status === 'expired' && (
        <div className={styles.card}>
          <h2 className={styles.cardTitle}>This request expired</h2>
          <p className={styles.muted}>Requests last 10 minutes. Run connect on the machine again for a new code.</p>
          <Button
            onClick={() => {
              setRequest(undefined);
              setCode('');
            }}
          >
            Enter another code
          </Button>
        </div>
      )}
    </article>
  );
}
