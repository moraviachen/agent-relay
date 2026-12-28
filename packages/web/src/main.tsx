import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { V2App } from './v2/V2App';
import './styles/global.css';

/**
 * One app, two servers. The v2 relay answers /healthz with its daemon
 * protocol version; the v1 server (on the Mac, over Tailscale) doesn't, so
 * it gets the v1 screens as before.
 */
async function detectMode(): Promise<'v1' | 'v2'> {
  try {
    const response = await fetch('/healthz', { headers: { accept: 'application/json' } });
    const body = (await response.json()) as { daemonProtocol?: unknown };
    return typeof body.daemonProtocol === 'number' || typeof body.daemonProtocol === 'string' ? 'v2' : 'v1';
  } catch {
    return 'v1';
  }
}

function Root() {
  const [mode, setMode] = useState<'v1' | 'v2'>();
  useEffect(() => void detectMode().then(setMode), []);
  if (!mode) return null;
  return mode === 'v2' ? <V2App /> : <App />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
