import type { ConnectionState } from '../api/eventStream';
import styles from './ConnectionBanner.module.css';

const MESSAGE: Partial<Record<ConnectionState, string>> = {
  connecting: 'Connecting to your Mac…',
  reconnecting: 'Reconnecting… Is the Mac awake and online?',
};

export function ConnectionBanner({ state }: { state: ConnectionState }) {
  const message = MESSAGE[state];
  if (!message) return null;
  return (
    <div className={styles.banner} role="status">
      {message}
    </div>
  );
}
