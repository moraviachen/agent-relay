import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildRelay } from './app.js';
import { openDatabase } from './db/database.js';
import { migrate } from './db/migrate.js';
import { RelayStore } from './store/RelayStore.js';

// Local default is loopback; on Fly.io set HOST=0.0.0.0 (milestone 5).
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 8080);
const dataDir = resolve(process.env.RELAY_DATA_DIR ?? '.relay-data');
const LEASE_CHECK_MS = 5_000;

const db = openDatabase(join(dataDir, 'relay.db'));
const applied = migrate(db);
const store = new RelayStore(db);

const tokenFile = join(dataDir, 'dev-token');
const devToken = process.env.RELAY_DEV_TOKEN ?? readOrCreateToken(tokenFile);

const app = buildRelay({ store, devToken, devEndpoints: process.env.RELAY_DEV_ENDPOINTS === '1', logger: true });
if (applied.length) app.log.info(`Applied migrations ${applied.join(', ')}`);
if (!process.env.RELAY_DEV_TOKEN) app.log.info(`Dev token is in ${tokenFile}`);

const leaseTimer = setInterval(() => {
  try {
    const expired = store.expireLeases();
    if (expired) app.log.info(`${expired} lease(s) expired`);
  } catch (error) {
    app.log.error(error);
  }
}, LEASE_CHECK_MS);

app.listen({ host, port }).catch((error: unknown) => {
  app.log.error(error);
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    clearInterval(leaseTimer);
    void app.close().then(() => {
      db.close();
      process.exit(0);
    });
  });
}

function readOrCreateToken(file: string): string {
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  const token = randomBytes(24).toString('base64url');
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return token;
}
