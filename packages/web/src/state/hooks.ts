import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { RelayContext, type RelayContextValue } from './RelayProvider';
import { sortedSessions } from './reducer';

const NAVIGATE_EVENT = 'relay:navigate';

export function useRelay(): RelayContextValue {
  const context = useContext(RelayContext);
  if (!context) throw new Error('useRelay must be used inside <RelayProvider>');
  return context;
}

export function useSessions() {
  const { state } = useRelay();
  return useMemo(() => sortedSessions(state), [state]);
}

/** One session plus its transcript, loading it on first use. */
export function useSession(sessionId: string | undefined) {
  const { state, loadTranscript } = useRelay();
  useEffect(() => {
    if (sessionId) void loadTranscript(sessionId);
  }, [sessionId, loadTranscript]);
  return {
    session: sessionId ? state.sessions[sessionId] : undefined,
    transcript: sessionId ? state.transcripts[sessionId] : undefined,
  };
}

/**
 * Tiny URL-backed navigation: `?session=<id>` selects a session, so the
 * phone's back gesture and reloads behave as expected. Swap for a router later.
 */
export function useSelectedSession(): [string | undefined, (id: string | undefined) => void] {
  const read = () => new URLSearchParams(window.location.search).get('session') ?? undefined;
  const [selected, setSelected] = useState(read);

  useEffect(() => {
    const onPop = () => setSelected(read());
    window.addEventListener('popstate', onPop);
    window.addEventListener(NAVIGATE_EVENT, onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener(NAVIGATE_EVENT, onPop);
    };
  }, []);

  const select = useCallback((id: string | undefined) => {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set('session', id);
    else url.searchParams.delete('session');
    url.searchParams.delete('view');
    if (url.href !== window.location.href) history.pushState(null, '', url);
    setSelected(id);
    // Let other instances of this hook (e.g. a link inside a transcript) stay in sync.
    window.dispatchEvent(new Event(NAVIGATE_EVENT));
  }, []);

  return [selected, select];
}

export type AppView = 'usage';

/** `?view=usage` shows a full page instead of a chat. Opening a session clears it. */
export function useView(): [AppView | undefined, (view: AppView | undefined) => void] {
  const read = () => (new URLSearchParams(window.location.search).get('view') as AppView | null) ?? undefined;
  const [view, setView] = useState(read);

  useEffect(() => {
    const onChange = () => setView(read());
    window.addEventListener('popstate', onChange);
    window.addEventListener(NAVIGATE_EVENT, onChange);
    return () => {
      window.removeEventListener('popstate', onChange);
      window.removeEventListener(NAVIGATE_EVENT, onChange);
    };
  }, []);

  const open = useCallback((next: AppView | undefined) => {
    const url = new URL(window.location.href);
    if (next) {
      url.searchParams.set('view', next);
      url.searchParams.delete('session');
    } else url.searchParams.delete('view');
    if (url.href !== window.location.href) history.pushState(null, '', url);
    setView(next);
    window.dispatchEvent(new Event(NAVIGATE_EVENT));
  }, []);

  return [view, open];
}
