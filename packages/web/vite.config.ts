import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// v1 server: 8765 (the default). v2 relay: RELAY_PORT=8080.
const serverPort = process.env.RELAY_PORT ?? '8765';
const target = `http://127.0.0.1:${serverPort}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // In dev, the UI runs on Vite and forwards API calls to the relay server.
    proxy: { '/api': target, '/auth': target, '/healthz': target },
  },
});
