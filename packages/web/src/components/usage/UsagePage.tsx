import { useEffect, useMemo, useState } from 'react';
import type { UsageDay, UsageReport } from '@relay/protocol';
import { formatTokens, formatUsd } from '../../lib/format';
import { useRelay } from '../../state/hooks';
import { DailyChart } from './DailyChart';
import { LimitMeters } from './LimitMeters';
import styles from './UsagePage.module.css';

const DAYS = 30;
const CHART_DAYS = 14;

interface Period {
  label: string;
  remote: number;
  local: number;
  costUsd: number;
}

function sum(days: UsageDay[], label: string): Period {
  const total = { label, remote: 0, local: 0, costUsd: 0 };
  for (const d of days) {
    total.remote += d.remote.inputTokens + d.remote.outputTokens;
    total.local += d.local.inputTokens + d.local.outputTokens;
    total.costUsd += d.remote.costUsd;
  }
  return total;
}

export function UsagePage({ onBack }: { onBack(): void }) {
  const { client, state } = useRelay();
  const [report, setReport] = useState<UsageReport>();
  const [error, setError] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);

  // Refetch when usage changes (the server tells us), at most about once a second.
  useEffect(() => {
    const timer = setTimeout(() => {
      client
        .usage(DAYS)
        .then((next) => {
          setReport(next);
          setError(undefined);
        })
        .catch(() => setError("Couldn't load usage from your Mac."));
    }, state.usageVersion === 0 ? 0 : 800);
    return () => clearTimeout(timer);
  }, [client, state.usageVersion]);

  const periods = useMemo(() => {
    if (!report) return [];
    const days = report.days;
    return [sum(days.slice(-1), 'Today'), sum(days.slice(-7), '7 days'), sum(days, '30 days')];
  }, [report]);

  // Live limit updates arrive as events; the report seeds them on first load.
  const limits = state.limits ?? report?.limits ?? null;

  const refreshLimits = async () => {
    setRefreshing(true);
    try {
      await client.refreshLimits();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <section className={styles.page} aria-labelledby="usage-title">
      <header className={styles.header}>
        <button className={styles.back} onClick={onBack} aria-label="Back to sessions">
          <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden>
            <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <h2 id="usage-title">Usage</h2>
      </header>

      <div className={styles.scroller}>
        <div className={styles.content}>
          {error && <p className={styles.error}>{error}</p>}

          <section className={styles.card} aria-labelledby="limits-title">
            <div className={styles.cardHeader}>
              <h3 id="limits-title">Claude plan limits</h3>
              <button className={styles.refresh} onClick={() => void refreshLimits()} disabled={refreshing}>
                {refreshing ? 'Checking…' : 'Refresh'}
              </button>
            </div>
            <LimitMeters limits={limits} />
          </section>

          <section className={styles.card} aria-labelledby="tokens-title">
            <h3 id="tokens-title">Tokens</h3>
            <div className={styles.tiles}>
              {periods.map((period) => {
                const total = period.remote + period.local;
                const localShare = total > 0 ? Math.round((period.local / total) * 100) : 0;
                return (
                  <div key={period.label} className={styles.tile}>
                    <div className={styles.tileLabel}>{period.label}</div>
                    <div className={styles.tileValue}>{formatTokens(period.remote)}</div>
                    <div className={styles.tileSub}>Claude tokens</div>
                    {period.costUsd > 0 && (
                      <div className={styles.tileSub} title="Estimated API-equivalent cost, not your plan's bill">
                        ~{formatUsd(period.costUsd)} est.
                      </div>
                    )}
                    <div className={styles.tileLocal}>
                      + {formatTokens(period.local)} local
                      {total > 0 && period.local > 0 && <span className={styles.share}> ({localShare}%)</span>}
                    </div>
                  </div>
                );
              })}
            </div>
            {report && <DailyChart days={report.days.slice(-CHART_DAYS)} />}
          </section>

          <p className={styles.footnote}>
            Tokens include cached context Claude re-reads, which is cheap and usually most of the total. The cost is
            Claude Code's estimate of the API price, not your plan's bill: on a Pro or Max plan, the limits above are
            what matter. Counting started when this version of Relay was installed.
          </p>
        </div>
      </div>
    </section>
  );
}
