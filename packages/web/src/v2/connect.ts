/**
 * The code a connecting machine shows, e.g. "K7QM-2XPA". People type it in any
 * case, with or without the dash; Crockford's look-alikes are accepted (the
 * relay normalises them too).
 */
export function formatConnectCode(input: string): string {
  const raw = input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
    .slice(0, 8);
  return raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

export function isCompleteConnectCode(code: string): boolean {
  return /^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(code);
}

const PENDING_KEY = 'relay.v2.connectCode';

/** Keeps a code from the machine's link across the GitHub sign-in round trip. */
export const pendingConnect = {
  save(code: string): void {
    try {
      sessionStorage.setItem(PENDING_KEY, code);
    } catch {
      // private mode: you can still type the code after signing in
    }
  },
  take(): string | undefined {
    try {
      const code = sessionStorage.getItem(PENDING_KEY) ?? undefined;
      sessionStorage.removeItem(PENDING_KEY);
      return code;
    } catch {
      return undefined;
    }
  },
};
