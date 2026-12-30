import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useState, type ReactNode } from 'react';
import { V2Client } from './api';
import { followEvents } from './events';
import { initialState, reduce, type V2Action, type V2State } from './state';

interface Store {
  state: V2State;
  client: V2Client;
  dispatch: (action: V2Action) => void;
  /** Fetches one job with its steps and approvals. */
  loadJob: (id: string) => Promise<void>;
  loadProjects: () => Promise<void>;
}

const StoreContext = createContext<Store | undefined>(undefined);

export function V2Provider({ children, onUnauthorized }: { children: ReactNode; onUnauthorized: () => void }) {
  const [state, dispatch] = useReducer(reduce, initialState);
  const [client] = useState(() => new V2Client(onUnauthorized));

  const loadJob = useCallback(async (id: string) => dispatch({ type: 'detail', detail: await client.job(id) }), [client]);
  const loadProjects = useCallback(async () => dispatch({ type: 'projects', projects: await client.projects() }), [client]);

  // Snapshots: right away, and again on every (re)connect of the live stream.
  const loadAll = useCallback(() => {
    void client.jobs().then((jobs) => dispatch({ type: 'jobs', jobs }), () => undefined);
    void loadProjects().catch(() => undefined);
    const open = new URLSearchParams(location.search).get('job');
    if (open) void loadJob(open).catch(() => undefined);
  }, [client, loadJob, loadProjects]);

  useEffect(loadAll, [loadAll]);

  useEffect(
    () =>
      followEvents(client, {
        onEvent: (event) => dispatch({ type: 'event', event }),
        onState: (connection) => {
          dispatch({ type: 'connection', state: connection });
          if (connection === 'unauthorized') onUnauthorized();
        },
        onOpen: loadAll,
      }),
    [client, loadAll, onUnauthorized],
  );

  const value = useMemo(() => ({ state, client, dispatch, loadJob, loadProjects }), [state, client, loadJob, loadProjects]);
  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error('useStore outside V2Provider');
  return store;
}

// --- Routing: ?job=<id> or ?view=devices, with the back button working --------------

export type Route =
  | { name: 'jobs' }
  | { name: 'job'; id: string }
  | { name: 'devices' }
  | { name: 'device'; id: string }
  | { name: 'account' }
  | { name: 'connect'; code?: string };

function readRoute(): Route {
  const params = new URLSearchParams(location.search);
  const job = params.get('job');
  if (job) return { name: 'job', id: job };
  const device = params.get('device');
  if (device) return { name: 'device', id: device };
  const connect = params.get('connect');
  if (connect !== null) return { name: 'connect', code: connect || undefined };
  if (params.get('view') === 'devices') return { name: 'devices' };
  if (params.get('view') === 'account') return { name: 'account' };
  return { name: 'jobs' };
}

export function useRoute(): [Route, (route: Route) => void] {
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const onPop = () => setRoute(readRoute());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const navigate = useCallback((next: Route) => {
    const query =
      next.name === 'job'
        ? `?job=${next.id}`
        : next.name === 'devices'
          ? '?view=devices'
          : next.name === 'device'
            ? `?device=${next.id}`
            : next.name === 'account'
              ? '?view=account'
          : next.name === 'connect'
            ? `?connect=${encodeURIComponent(next.code ?? '')}`
            : '/';
    history.pushState(null, '', query);
    setRoute(next);
    window.scrollTo(0, 0);
  }, []);
  return [route, navigate];
}
