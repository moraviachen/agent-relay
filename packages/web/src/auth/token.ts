const STORAGE_KEY = 'agent-relay.token';

/**
 * Pairing links look like https://my-mac.ts.net/#token=...
 * The fragment never reaches the server; we store it and scrub it from the URL.
 */
export function takeTokenFromUrl(): string | undefined {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const token = params.get('token');
  if (!token) return undefined;
  history.replaceState(null, '', window.location.pathname + window.location.search);
  saveToken(token);
  return token;
}

export function loadToken(): string | undefined {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function saveToken(token: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, token);
  } catch {
    // Private mode etc.: the token stays in memory for this tab only.
  }
}

export function clearToken(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}
