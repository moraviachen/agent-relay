import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, hostname, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { daemonConfigPath, defaultChatRoot, loadDaemonConfig, moveKey, relayHome, resolveSettings, storeIdentity, withKey } from './config.js';
import { connectDevice } from './connect.js';
import { detectCapabilities } from './agents.js';
import { Daemon, FATAL_CLOSE } from './Daemon.js';
import { pairDevice } from './pair.js';
import { checkModel } from './check.js';
import { AgentRunner, defaultLogDir, defaultWorktreeRoot } from './runners/agent.js';
import { AgentChatRunner } from './runners/chat.js';
import { FakeChatRunner, FakeRunner } from './runners/fake.js';
import type { StepRunner } from './runners/types.js';

const usage = `Agent Relay daemon

  npm run daemon -- connect <relay-url> [--name "My Mac"]   connect this machine: approve it on your phone
                    [--no-browser] [--no-service] [--no-keychain]
  npm run daemon -- pair <relay-url> <code> [--name "My Mac"]   or pair with a code from the app
  npm run daemon -- run            real agents: Claude plans and reviews, the local model implements
  npm run daemon -- run --fake     pretend steps (RELAY_FAKE_STEP_MS), for trying the relay
  npm run daemon -- check          ask the local model to say PONG, to test it
  npm run daemon -- keychain       move this machine's key from daemon.json into the macOS Keychain (--undo: back)

Connecting again (to another relay, or after revoking) keeps your settings in daemon.json.`;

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
      const { config, warning } = storeIdentity(await pairDevice(relayUrl, code, name), loadDaemonConfig(), {
        useKeychain: !args.includes('--no-keychain'),
      });
      console.log(`Paired as device ${config.deviceId}. ${whereKey(config)} Start with: npm run daemon -- run`);
      if (warning) console.log(warning);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
    break;
  }
  case 'connect': {
    const previous = loadDaemonConfig();
    const relayUrl = args.find((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--name') ?? previous?.relayUrl;
    const nameIndex = args.indexOf('--name');
    const name = nameIndex >= 0 ? args[nameIndex + 1]! : hostname().replace(/\.local$/, '');
    if (!relayUrl) {
      console.error(usage);
      process.exit(1);
    }
    const abort = new AbortController();
    process.once('SIGINT', () => abort.abort());
    try {
      const identity = await connectDevice(relayUrl, {
        name,
        signal: abort.signal,
        onCode: (started) => {
          const minutes = Math.round((started.expiresAt - Date.now()) / 60_000);
          console.log(`\nTo connect "${name}", open this on your phone or here, signed in:\n\n  ${started.verifyUrl}\n`);
          console.log(`and check it shows this code:  ${started.code}\n`);
          console.log(`(Or open the app's Macs tab and enter the code.) Waiting for you to allow it, up to ${minutes} minutes…`);
          if (!args.includes('--no-browser')) openInBrowser(started.verifyUrl);
        },
      });
      const { config, warning } = storeIdentity(identity, previous, { useKeychain: !args.includes('--no-keychain') });
      console.log(`\nConnected as device ${config.deviceId}. ${whereKey(config)}`);
      if (warning) console.log(warning);
      if (previous && previous.deviceId !== config.deviceId) {
        console.log('The old pairing stops working here; you can revoke it in the Macs tab.');
      }
      await offerService(args.includes('--no-service'));
    } catch (error) {
      if (abort.signal.aborted) console.error('\nStopped. Nothing was saved.');
      else console.error(`\n${(error as Error).message}`);
      process.exit(1);
    }
    process.exit(0);
  }
  case 'keychain': {
    const config = loadDaemonConfig();
    if (!config) {
      console.error(`Not connected yet (no ${daemonConfigPath}).`);
      process.exit(1);
    }
    try {
      const moved = moveKey(config, !args.includes('--undo'));
      console.log(whereKey(moved));
      console.log('Restart the daemon to use it: npm run daemon:service -- restart');
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
    break;
  }
  case 'run': {
    const stored = loadDaemonConfig();
    if (!stored) {
      console.error(`Not paired yet (no ${daemonConfigPath}).\n\n${usage}`);
      process.exit(1);
    }
    let config: ReturnType<typeof withKey>;
    try {
      config = withKey(stored);
    } catch (error) {
      console.error((error as Error).message);
      process.exit(1);
    }
    console.log(`[daemon] key: ${stored.keyStore === 'keychain' ? 'macOS Keychain' : `${daemonConfigPath} (move it to the Keychain: npm run daemon -- keychain)`}`);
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
      console.log(`[daemon] agents: ${settings.profiles.map((p) => p.id + (settings.disabled.has(p.id) ? ' (switched off)' : '')).join(', ')}; the relay picks one per role`);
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
    const settings = resolveSettings(config);
    const chat = args.includes('--fake')
      ? new FakeChatRunner()
      : new AgentChatRunner({ profiles: settings.profiles, disabled: settings.disabled, chatRoot: defaultChatRoot(relayHome) });
    const daemon = new Daemon({ ...config, runner, chat, capabilities: () => detectCapabilities(settings) });
    daemon.on('ready', () => console.log(`[daemon] connected to ${config.relayUrl}`));
    daemon.on('assigned', (step) => console.log(`[daemon] ${step.kind} step ${step.stepId} (attempt ${step.attempt})`));
    daemon.on('chat', (turn) => console.log(`[daemon] chat reply ${turn.turnId} (${turn.agent.agent}${turn.agent.model ? ` ${turn.agent.model}` : ''})`));
    daemon.on('asking', (step, request) =>
      console.log(`[daemon] ${step.kind} step wants ${request.tool} ${JSON.stringify(request.input).slice(0, 120)}: waiting for your answer`),
    );
    daemon.on('disconnected', (code: number, reason: string) => {
      if (!FATAL_CLOSE.has(code)) console.log(`[daemon] disconnected (${reason || code}); reconnecting`);
    });
    // Under the background service, exit "successfully" on a refusal that
    // retrying can't fix (revoked, bad key), so launchd doesn't keep restarting it.
    daemon.on('fatal', () => process.exit(process.env.RELAY_DAEMON_SERVICE === '1' ? 0 : 1));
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

/** Opens a link in the default browser; if that fails, the printed link is enough. */
function openInBrowser(url: string): void {
  const p = platform();
  const [cmd, cmdArgs] =
    p === 'darwin' ? ['open', [url]] : p === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd as string, cmdArgs as string[], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    // no browser here (SSH, a server): the link above still works on the phone
  }
}

/** After connecting on a Mac: install or restart the background service if you say so. */
async function offerService(skip: boolean): Promise<void> {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts/daemon-service.sh');
  const installed = existsSync(join(homedir(), 'Library/LaunchAgents/com.agentrelay.daemon.plist'));
  if (skip || platform() !== 'darwin' || !existsSync(script) || !process.stdin.isTTY) {
    console.log(
      installed
        ? 'Restart the background service to use it: npm run daemon:service -- restart'
        : 'Start it with: npm run daemon -- run   (or in the background: npm run daemon:service -- install)',
    );
    return;
  }
  const question = installed
    ? 'Restart the background service with this connection? [Y/n] '
    : 'Run it in the background now and at every login? [Y/n] ';
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`\n${question}`)).trim().toLowerCase();
  rl.close();
  if (answer === '' || answer === 'y' || answer === 'yes') {
    spawnSync('bash', [script, 'install'], { stdio: 'inherit' });
  } else {
    console.log('Start it with: npm run daemon -- run');
  }
}

function whereKey(config: { keyStore?: string }): string {
  return config.keyStore === 'keychain'
    ? `Its private key is in the macOS Keychain; settings are in ${daemonConfigPath}.`
    : `Saved to ${daemonConfigPath} (readable only by you).`;
}
