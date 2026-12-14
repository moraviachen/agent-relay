import { buildRelay } from './app.js';

// Local default is loopback; on Fly.io set HOST=0.0.0.0 (milestone 5).
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 8080);

const app = buildRelay({ logger: true });
app.listen({ host, port }).catch((error: unknown) => {
  app.log.error(error);
  process.exit(1);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void app.close().then(() => process.exit(0)));
}
