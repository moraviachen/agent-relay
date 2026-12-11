import { createContext, useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import type { ServerInfo } from '@relay/protocol';
import { RelayClient } from '../api/client';
import { connectEventStream, type ConnectionState } from '../api/eventStream';
import { initialState, relayReducer, type RelayState } from './reducer';

export interface RelayContextValue {
  client: RelayClient;
  state: RelayState;
  connection: ConnectionState;
  info: ServerInfo | undefined;
  /** Fetch (or refetch) one session's transcript. */
  loadTranscript(sessionId: string): Promise<void>;
}

export const RelayContext = createContext<RelayContextValue | null>(null);

/**
 * Owns the connection to one relay server: the REST client, the live event
 * stream, and the reducer that mirrors server state.
 */
export function RelayProvider({ token, onUnauthorized, children }: {
  token: string;
  onUnauthorized(): void;
  children: ReactNode;
}) {
  const client = useMemo(() => new RelayClient(token), [token]);
  const [state, dispatch] = useReducer(relayReducer, initialState);
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [info, setInfo] = useState<ServerInfo>();

  // Transcripts the user has open; refetched after reconnects so nothing is missed.
  const openTranscripts = useRef(new Set<string>());

  const loadTranscript = useCallback(
    async (sessionId: string) => {
      openTranscripts.current.add(sessionId);
      try {
        dispatch({ type: 'transcript.loaded', detail: await client.getSession(sessionId) });
      } catch {
        openTranscripts.current.delete(sessionId);
      }
    },
    [client],
  );

  useEffect(() => {
    return connectEventStream(client, {
      onState: (next) => {
        setConnection(next);
        if (next === 'unauthorized') onUnauthorized();
      },
      onEvent: (event) => dispatch({ type: 'event', event }),
      onOpen: () => {
        void client.info().then(setInfo).catch(() => undefined);
        void client.listSessions().then((sessions) => dispatch({ type: 'sessions.loaded', sessions }));
        // Seeds the limit banner; also asks the server to refresh plan limits.
        void client.usage(1).then((report) => dispatch({ type: 'limits.loaded', limits: report.limits })).catch(() => undefined);
        for (const id of openTranscripts.current) void loadTranscript(id);
      },
    });
  }, [client, loadTranscript, onUnauthorized]);

  const value = useMemo(
    () => ({ client, state, connection, info, loadTranscript }),
    [client, state, connection, info, loadTranscript],
  );
  return <RelayContext.Provider value={value}>{children}</RelayContext.Provider>;
}
