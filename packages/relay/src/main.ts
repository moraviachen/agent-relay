import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelay } from './app.js';
import { openDatabase } from './db/database.js';
import { migrate } from './db/migrate.js';

// Local default is loopback; on Fly.io set HOST=0.0.0.0.
const env = process.env;
const production = env.NODE_ENV === 'production';
const host = env.HOST ?? '127.0.0.1';
const port = Number(env.PORT ?? 8080);
const dataDir = resolve(env.RELAY_DATA_DIR ?? '.relay-data');
const ms = (name: string) => (env[name] ? Number(env[name]) : undefined);

const db = openDatabase(join(dataDir, 'relay.db'));
const applied = migrate(db);

// The dev token: always from RELAY_DEV_TOKEN in production (or none at all);
// locally, made once and kept in .relay-data/dev-token.
const tokenFile = join(dataDir, 'dev-token');
const devToken = env.RELAY_DEV_TOKEN ?? (production ? undefined : readOrCreateToken(tokenFile));

const github =
  env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
    ? {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
        allowedIds: (env.ALLOWED_GITHUB_IDS ?? '').split(',').map((id) => Number(id.trim())).filter(Number.isInteger),
      }
    : undefined;

// The phone app, if it has been built (npm run build -w @relay/web).
const webDist = resolve(env.RELAY_WEB_DIST ?? join(dirname(fileURLToPath(import.meta.url)), '../../web/dist'));

const { app } = createRelay({
  db,
  auth: { devToken, github, publicUrl: env.PUBLIC_URL },
  devEndpoints: env.RELAY_DEV_ENDPOINTS === '1',
  logger: true,
  trustProxy: env.TRUST_PROXY === '1',
  webDist: existsSync(join(webDist, 'index.html')) ? webDist : undefined,
  hub: { leaseMs: ms('RELAY_LEASE_MS'), heartbeatMs: ms('RELAY_HEARTBEAT_MS'), tickMs: ms('RELAY_TICK_MS') },
});
if (applied.length) app.log.info(`Applied migrations ${applied.join(', ')}`);
if (devToken && !env.RELAY_DEV_TOKEN) app.log.info(`Dev token is in ${tokenFile}`);
if (existsSync(join(webDist, 'index.html'))) app.log.info(`Serving the phone app from ${webDist}`);
else app.log.info('Phone app not built (npm run build -w @relay/web); serving the API only');
if (github) app.log.info(`GitHub sign-in on for ${github.allowedIds.length} account(s)`);
else app.log.info('GitHub sign-in off (set GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, ALLOWED_GITHUB_IDS, PUBLIC_URL)');
if (production && github && !github.allowedIds.length) app.log.warn('ALLOWED_GITHUB_IDS is empty: nobody can sign in');

app.listen({ host, port }).catch((error: unknown) => {
  app.log.error(error);
  process.exit(1);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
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
