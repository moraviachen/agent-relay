export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`;
}

/** Estimated API-equivalent cost; tiny amounts shown as "<$0.01". */
export function formatUsd(n: number): string {
  if (n <= 0) return '$0';
  if (n < 0.01) return '<$0.01';
  return `$${n < 100 ? n.toFixed(2) : Math.round(n).toLocaleString()}`;
}

/** "7:40 PM" today, "Tue 5:00 PM" this week, else a date. */
export function formatReset(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (at.toDateString() === now.toDateString()) return time;
  if (at.getTime() - now.getTime() < 6 * 86_400_000) {
    return `${at.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
  }
  return at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
