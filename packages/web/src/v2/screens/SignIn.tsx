import { useState } from 'react';
import { Button } from '../../components/ui/Button';
import type { AuthConfig } from '../api';
import styles from '../v2.module.css';

export function SignIn({ config, error, onToken }: { config: AuthConfig; error?: string; onToken: (token: string) => void }) {
  const [token, setToken] = useState('');
  return (
    <div className={styles.signIn}>
      <h1>Agent Relay</h1>
      <p className={styles.muted}>Give your Mac's coding agents work, review their plans and answer their questions.</p>
      {error && <p className={styles.error}>{error}</p>}
      {config.github && (
        <a className={styles.githubButton} href="/auth/github">
          Sign in with GitHub
        </a>
      )}
      {config.devToken && (
        <form
          className={styles.stack}
          onSubmit={(event) => {
            event.preventDefault();
            if (token.trim()) onToken(token.trim());
          }}
        >
          <label className={styles.label}>
            {config.github ? 'Or use the dev token' : 'Dev token'}
            <input
              className={styles.input}
              type="password"
              autoComplete="off"
              placeholder="From packages/relay/.relay-data/dev-token"
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
          </label>
          <Button type="submit" variant={config.github ? 'secondary' : 'primary'} disabled={!token.trim()}>
            Continue
          </Button>
        </form>
      )}
      {!config.github && !config.devToken && <p className={styles.error}>This relay has no way to sign in configured.</p>}
    </div>
  );
}
