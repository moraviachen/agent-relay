import type { PlanLimits, PlanLimitWindow } from '@relay/protocol';
import { formatReset } from '../../lib/format';
import { relativeTime } from '../../lib/time';
import styles from './LimitMeters.module.css';

const STATUS_TEXT: Record<NonNullable<PlanLimitWindow['status']>, string> = {
  allowed: '',
  allowed_warning: 'Close to the limit',
  rejected: 'Limit reached',
};

/** One meter per Claude plan window (5-hour, weekly, per-model). */
export function LimitMeters({ limits }: { limits: PlanLimits | null }) {
  if (!limits) {
    return <p className={styles.empty}>Checking with Claude Code…</p>;
  }
  return (
    <div className={styles.wrap}>
      {limits.windows.length === 0 && <p className={styles.empty}>{limits.note ?? 'No plan limits reported yet.'}</p>}
      <ul className={styles.list}>
        {limits.windows.map((window) => {
          const pct = window.utilization === null ? null : Math.max(0, Math.min(100, window.utilization));
          const status = window.status ?? 'allowed';
          return (
            <li key={window.id} className={styles.row} data-status={status}>
              <div className={styles.top}>
                <span className={styles.label}>{window.label}</span>
                <span className={styles.value}>{pct === null ? '—' : `${Math.round(pct)}% used`}</span>
              </div>
              <div
                className={styles.track}
                role="meter"
                aria-label={`${window.label} usage`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct ?? undefined}
                aria-valuetext={pct === null ? 'unknown' : `${Math.round(pct)} percent`}
              >
                {pct !== null && <div className={styles.fill} style={{ width: `${Math.max(pct, 1.5)}%` }} />}
              </div>
              <div className={styles.meta}>
                {status !== 'allowed' && (
                  <span className={styles.status}>
                    <span aria-hidden>{status === 'rejected' ? '⛔' : '⚠'}</span> {STATUS_TEXT[status]}
                  </span>
                )}
                {window.resetsAt && <span>Resets {formatReset(window.resetsAt)}</span>}
              </div>
            </li>
          );
        })}
      </ul>
      <p className={styles.source}>
        {limits.source === 'usage' ? 'From Claude Code' : 'From limit warnings seen in sessions'}
        {limits.subscriptionType && ` · ${limits.subscriptionType[0]!.toUpperCase()}${limits.subscriptionType.slice(1)} plan`}
        {' · '}updated {relativeTime(limits.updatedAt)}
      </p>
    </div>
  );
}
