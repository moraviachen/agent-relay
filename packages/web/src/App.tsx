import { useCallback, useState } from 'react';
import { clearToken, loadToken, saveToken, takeTokenFromUrl } from './auth/token';
import { AppShell } from './components/AppShell';
import { PairScreen } from './components/PairScreen';
import { RelayProvider } from './state/RelayProvider';

export function App() {
  const [token, setToken] = useState(() => takeTokenFromUrl() ?? loadToken());
  const [rejected, setRejected] = useState(false);

  const onUnauthorized = useCallback(() => {
    clearToken();
    setToken(undefined);
    setRejected(true);
  }, []);

  if (!token) {
    return (
      <PairScreen
        rejected={rejected}
        onPair={(value) => {
          saveToken(value);
          setRejected(false);
          setToken(value);
        }}
      />
    );
  }

  return (
    <RelayProvider token={token} onUnauthorized={onUnauthorized}>
      <AppShell onSignOut={onUnauthorized} />
    </RelayProvider>
  );
}
