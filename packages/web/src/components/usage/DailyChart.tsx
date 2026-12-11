import { useMemo, useState } from 'react';
import type { UsageDay } from '@relay/protocol';
import { formatTokens, formatUsd } from '../../lib/format';
import styles from './DailyChart.module.css';

const tokens = (t: { inputTokens: number; outputTokens: number }) => t.inputTokens + t.outputTokens;

/** "Nice" axis maximum: 1, 2 or 5 × 10^n, at least the data max. */
function niceMax(value: number): number {
  if (value <= 0) return 1000;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 5, 10]) if (value <= step * power) return step * power;
  return 10 * power;
}

function shortDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function weekday(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString(undefined, { weekday: 'narrow' });
}

/** Stacked daily bars: Claude (bottom) and local models (top), with hover/tap details and a table view. */
export function DailyChart({ days }: { days: UsageDay[] }) {
  const [active, setActive] = useState<number>();
  const max = useMemo(() => niceMax(Math.max(...days.map((d) => tokens(d.remote) + tokens(d.local)))), [days]);
  const pct = (v: number) => `${(v / max) * 100}%`;
  const shown = active ?? days.length - 1;
  const day = days[shown];

  return (
    <div className={styles.chart}>
      <ul className={styles.legend} aria-label="Legend">
        <li>
          <span className={styles.swatch} data-series="remote" aria-hidden /> Claude
        </li>
        <li>
          <span className={styles.swatch} data-series="local" aria-hidden /> Local models
        </li>
      </ul>

      <div className={styles.plot}>
        <div className={styles.axis} aria-hidden>
          <span style={{ bottom: '100%' }}>{formatTokens(max)}</span>
          <span style={{ bottom: '50%' }}>{formatTokens(max / 2)}</span>
          <span style={{ bottom: '0%' }}>0</span>
        </div>

        <div className={styles.area} onPointerLeave={() => setActive(undefined)} data-hovering={active !== undefined || undefined}>
          <div className={styles.gridline} style={{ bottom: '100%' }} aria-hidden />
          <div className={styles.gridline} style={{ bottom: '50%' }} aria-hidden />
          <div className={styles.columns} role="group" aria-label={`Tokens per day, last ${days.length} days`}>
            {days.map((d, i) => {
              const remote = tokens(d.remote);
              const local = tokens(d.local);
              return (
                // The whole column is the hit target, bigger than the bar itself.
                <button
                  key={d.date}
                  className={styles.column}
                  data-active={i === shown || undefined}
                  aria-label={`${shortDate(d.date)}: Claude ${formatTokens(remote)} tokens, local ${formatTokens(local)} tokens`}
                  aria-pressed={i === active}
                  onPointerEnter={() => setActive(i)}
                  onFocus={() => setActive(i)}
                  onClick={() => setActive(i)}
                >
                  <span className={styles.stack}>
                    {remote > 0 && <span className={styles.remote} style={{ height: pct(remote) }} />}
                    {local > 0 && <span className={styles.local} style={{ height: pct(local) }} />}
                  </span>
                </button>
              );
            })}
          </div>
          <div className={styles.ticks} aria-hidden>
            {days.map((d, i) => (
              <span key={d.date} data-today={i === days.length - 1 || undefined}>
                {weekday(d.date)}
              </span>
            ))}
          </div>
        </div>
      </div>

      {day && (
        <div className={styles.readout} aria-live="polite">
          <strong>{shown === days.length - 1 ? 'Today' : shortDate(day.date)}</strong>
          <span>
            <span className={styles.swatch} data-series="remote" aria-hidden /> Claude {formatTokens(tokens(day.remote))}
            {day.remote.costUsd > 0 && ` (~${formatUsd(day.remote.costUsd)})`}
          </span>
          <span>
            <span className={styles.swatch} data-series="local" aria-hidden /> Local {formatTokens(tokens(day.local))}
          </span>
        </div>
      )}

      <details className={styles.table}>
        <summary>Show as table</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Claude tokens</th>
              <th scope="col">Est. API cost</th>
              <th scope="col">Local tokens</th>
            </tr>
          </thead>
          <tbody>
            {[...days].reverse().map((d) => (
              <tr key={d.date}>
                <th scope="row">{shortDate(d.date)}</th>
                <td>{formatTokens(tokens(d.remote))}</td>
                <td>{formatUsd(d.remote.costUsd)}</td>
                <td>{formatTokens(tokens(d.local))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
