import { useState } from 'react';
import { parseToken } from '../auth/parseToken';
import { QrScanner } from './pairing/QrScanner';
import { Button } from './ui/Button';
import styles from './PairScreen.module.css';

export function PairScreen({ rejected, onPair }: { rejected: boolean; onPair(token: string): void }) {
  const [scanning, setScanning] = useState(false);
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState(false);

  const submit = () => {
    const token = parseToken(value);
    if (token) onPair(token);
    else setInvalid(true);
  };

  return (
    <main className={styles.screen}>
      <div className={styles.card}>
        <img src="/icon.svg" alt="" width={48} height={48} />
        <h1>Pair with your Mac</h1>
        <p>
          On the Mac, run <code>npm run pair</code>, then scan the QR code here. You only need to do this once on
          each device. An app on your home screen pairs separately from Safari.
        </p>
        {rejected && <p className={styles.error}>That token was rejected. It may have been rotated.</p>}

        <Button variant="primary" className={styles.scan} onClick={() => setScanning(true)}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>
            <path
              d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M7 12h10"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
          Scan QR code
        </Button>

        <div className={styles.divider}>
          <span>or paste the pairing link</span>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <input
            className={styles.input}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setInvalid(false);
            }}
            placeholder="https://…ts.net/#token=…"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            aria-label="Pairing link or token"
            aria-invalid={invalid || undefined}
          />
          {invalid && <p className={styles.error}>That doesn't look like a pairing link or token.</p>}
          <Button type="submit" disabled={!value.trim()}>
            Connect
          </Button>
        </form>
      </div>

      {scanning && (
        <QrScanner
          onCancel={() => setScanning(false)}
          onResult={(text) => {
            const token = parseToken(text);
            if (!token) return false;
            setScanning(false);
            onPair(token);
            return true;
          }}
        />
      )}
    </main>
  );
}
