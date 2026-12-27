import { hostname } from 'node:os';
import { daemonConfigPath, loadDaemonConfig, saveDaemonConfig } from './config.js';
import { Daemon } from './Daemon.js';
import { pairDevice } from './pair.js';
import { FakeRunner } from './runners/fake.js';

const usage = `Agent Relay daemon (milestone 3: runs fake steps)

  npm run daemon -- pair <relay-url> <code> [--name "My Mac"]
  npm run daemon -- run

Make a pairing code first:
  curl -H "Authorization: Bearer <dev token>" -X POST <relay-url>/api/devices/pairing-codes`;

const [command = 'run', ...args] = process.argv.slice(2);

switch (command) {
  case 'pair': {
    const [relayUrl, code] = args.filter((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--name');
    const nameIndex = args.indexOf('--name');
    const name = nameIndex >= 0 ? args[nameIndex + 1]! : hostname().replace(/\.local$/, '');
    if (!relayUrl || !code) {
      console.error(usage);
      process.exit(1);
    }
    try {
      const config = await pairDevice(relayUrl, code, name);
      saveDaemonConfig(config);
      console.log(`Paired as device ${config.deviceId}. Saved to ${daemonConfigPath}. Start with: npm run daemon -- run`);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
    break;
  }
  case 'run': {
    const config = loadDaemonConfig();
    if (!config) {
      console.error(`Not paired yet (no ${daemonConfigPath}).\n\n${usage}`);
      process.exit(1);
    }
    const delay = Number(process.env.RELAY_FAKE_STEP_MS ?? 3000);
    const daemon = new Daemon({ ...config, runner: new FakeRunner(delay) });
    daemon.on('ready', () => console.log(`[daemon] connected to ${config.relayUrl}`));
    daemon.on('assigned', (step) => console.log(`[daemon] ${step.kind} step ${step.stepId} (attempt ${step.attempt})`));
    daemon.on('fatal', () => process.exit(1));
    daemon.start();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        daemon.stop();
        setTimeout(() => process.exit(0), 200);
      });
    }
    break;
  }
  default:
    console.log(usage);
}
