import { formatReset } from '../../lib/format';
import { useRelay } from '../../state/hooks';
import styles from './LimitBanner.module.css';

/** Shown in the sidebar when a Claude plan window is nearly or fully used. Tap for details. */
export function LimitBanner({ onOpen }: { onOpen(): void }) {
  const { state } = useRelay();
  const windows = state.limits?.windows ?? [];
  const blocked = windows.find((w) => w.status === 'rejected');
  const warning = windows.find((w) => w.status === 'allowed_warning');
  const window = blocked ?? warning;
  if (!window) return null;

  const resets = window.resetsAt ? ` · resets ${formatReset(window.resetsAt)}` : '';
  const text = blocked
    ? `Claude ${window.label.toLowerCase()} limit reached${resets}`
    : `Claude at ${window.utilization === null ? 'over 80' : Math.round(window.utilization)}% of ${window.label.toLowerCase()} limit${resets}`;

  return (
    <button className={styles.banner} data-level={blocked ? 'critical' : 'warning'} onClick={onOpen}>
      <span aria-hidden>{blocked ? '⛔' : '⚠'}</span>
      <span>{text}</span>
    </button>
  );
}
