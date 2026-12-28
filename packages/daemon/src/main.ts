import { hostname } from 'node:os';
import { daemonConfigPath, loadDaemonConfig, relayHome, resolveSettings, saveDaemonConfig } from './config.js';
import { Daemon } from './Daemon.js';
import { pairDevice } from './pair.js';
import { checkModel } from './check.js';
import { AgentRunner, defaultLogDir, defaultWorktreeRoot } from './runners/agent.js';
import { FakeRunner } from './runners/fake.js';
import type { StepRunner } from './runners/types.js';

const usage = `Agent Relay daemon

  npm run daemon -- pair <relay-url> <code> [--name "My Mac"]
  npm run daemon -- run            real agents: Claude plans and reviews, the local model implements
  npm run daemon -- run --fake     pretend steps (RELAY_FAKE_STEP_MS), for trying the relay
  npm run daemon -- check          ask the local model to say PONG, to test it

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
    let runner: StepRunner;
    if (args.includes('--fake')) {
      runner = new FakeRunner(Number(process.env.RELAY_FAKE_STEP_MS ?? 3000));
      console.log('[daemon] fake steps');
    } else {
      const settings = resolveSettings(config);
      runner = new AgentRunner({
        ...settings,
        worktreeRoot: defaultWorktreeRoot(relayHome),
        logDir: defaultLogDir(relayHome),
        log: (line) => console.log(`[daemon] ${line}`),
      });
      console.log(`[daemon] plan + review: ${settings.planner.label}; implement: ${settings.worker.label}`);
      console.log(`[daemon] jobs may run in: ${settings.allowedWorkdirs.join(', ')}`);
      console.log(`[daemon] step transcripts: ${defaultLogDir(relayHome)}`);
      if (!args.includes('--skip-check')) {
        console.log(`[daemon] checking ${settings.worker.label}…`);
        const check = await checkModel(settings.worker);
        if (check.ok) console.log(`[daemon] ${check.detail}`);
        else {
          console.error(`[daemon] WARNING: ${check.detail}`);
          console.error('[daemon] Implement steps will fail until this works. See "Local model" in the README. (--skip-check skips this.)');
        }
      }
    }
    const daemon = new Daemon({ ...config, runner });
    daemon.on('ready', () => console.log(`[daemon] connected to ${config.relayUrl}`));
    daemon.on('assigned', (step) => console.log(`[daemon] ${step.kind} step ${step.stepId} (attempt ${step.attempt})`));
    daemon.on('asking', (step, request) =>
      console.log(`[daemon] ${step.kind} step wants ${request.tool} ${JSON.stringify(request.input).slice(0, 120)}: waiting for your answer`),
    );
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
  case 'check': {
    const config = loadDaemonConfig();
    const settings = resolveSettings(config ?? ({} as never));
    for (const profile of [settings.worker]) {
      console.log(`Checking ${profile.label} (${profile.model ?? 'default model'})…`);
      const check = await checkModel(profile);
      console.log(check.ok ? `OK: ${check.detail}` : `FAILED: ${check.detail}`);
      if (!check.ok) process.exitCode = 1;
    }
    break;
  }
  default:
    console.log(usage);
}
