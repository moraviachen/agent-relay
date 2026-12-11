import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const serverPort = process.env.RELAY_PORT ?? '8765';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // In dev, the UI runs on Vite and forwards API calls to the relay server.
    proxy: { '/api': `http://127.0.0.1:${serverPort}` },
  },
});
