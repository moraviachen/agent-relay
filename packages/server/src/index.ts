import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackendRegistry } from './backends/registry.js';
import { join } from 'node:path';
import { probeClaudeUsage } from './backends/claude/usageProbe.js';
import { loadConfig, relayHome, sessionsDir } from './config.js';
import { LimitsService } from './usage/LimitsService.js';
import { UsageLedger } from './usage/UsageLedger.js';
import { DelegationService } from './delegation/DelegationService.js';
import { EventHub } from './events/EventHub.js';
import { buildApp } from './http/app.js';
import { SessionManager } from './sessions/SessionManager.js';
import { JsonFileSessionStore } from './sessions/SessionStore.js';
import { pairingUrls } from './cli/pairing.js';

const here = dirname(fileURLToPath(import.meta.url));
const webDist = resolve(here, '../../web/dist');

async function main(): Promise<void> {
  const config = loadConfig();
  const hub = new EventHub();
  const backends = BackendRegistry.fromConfig(config);
  const sessions = new SessionManager(backends, new JsonFileSessionStore(sessionsDir), hub, {
    defaultWorkdir: config.defaultWorkdir,
    allowed: config.allowedWorkdirs,
  });

  // Usage: daily ledger + Claude plan limits. Clients refetch on these events.
  let usageChangeTimer: NodeJS.Timeout | undefined;
  const ledger = new UsageLedger(join(relayHome, 'usage.json'), () => {
    if (usageChangeTimer) return;
    usageChangeTimer = setTimeout(() => {
      usageChangeTimer = undefined;
      hub.publish({ type: 'usage.changed' });
    }, 1000);
  });
  const claudeProfile = config.agents.find((a) => a.id === 'claude-code') ?? config.agents.find((a) => !a.ollamaUrl);
  const limits = new LimitsService(
    async () => (claudeProfile ? probeClaudeUsage(claudeProfile) : undefined),
    (latest) => hub.publish({ type: 'limits.changed', limits: latest }),
  );
  sessions.attachUsage({
    onUsage: (isLocal, delta) => {
      ledger.record(isLocal, delta);
      // A Claude turn just used some of the plan: refresh limits (at most once a minute).
      if (!isLocal) void limits.refresh();
    },
    onRateLimit: (info) => limits.applyRateLimitEvent(info),
  });

  const delegation = new DelegationService(sessions, backends, {
    baseUrl: () => `http://127.0.0.1:${config.port}`,
    waitSeconds: config.delegation.waitSeconds,
  });
  sessions.attachDelegation(delegation);

  const app = await buildApp({
    token: config.token,
    sessions,
    backends,
    hub,
    delegation,
    usage: { ledger, limits },
    webDist,
    logger: process.env.RELAY_LOG === '1',
    serverInfo: { defaultWorkdir: config.defaultWorkdir, allowedWorkdirs: config.allowedWorkdirs },
  });

  await app.listen({ host: config.host, port: config.port });
  console.log(`Agent Relay listening on http://${config.host}:${config.port}`);
  const urls = await pairingUrls(config);
  console.log(`Open on this Mac: ${urls.local}`);
  if (urls.tailnet) console.log(`Open from your tailnet: ${urls.tailnet}`);
  console.log('Run `npm run pair` to show a QR code for your phone.');

  let shuttingDown = false;
  const shutdown = async () => {
    // A second Ctrl+C means "quit now".
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    console.log('\nStopping agents and saving sessions… (Ctrl+C again to force quit)');
    // Never hang: give a clean shutdown 5 seconds, then exit anyway.
    setTimeout(() => process.exit(0), 5000).unref();
    await sessions.shutdown().catch(() => undefined);
    ledger.flush();
    await app.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
