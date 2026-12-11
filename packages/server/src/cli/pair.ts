import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import qrcode from 'qrcode-terminal';
import { generateToken, loadConfig, relayHome, saveConfig } from '../config.js';
import { pairingUrls } from './pairing.js';
import { pairingPage } from './qrSvg.js';

/**
 * npm run pair                      show a QR code in the terminal
 * npm run pair -- --open            show a big, sharp QR code in your browser (easiest to scan)
 * npm run pair -- --copy            copy the pairing link (paste it on an iPhone via Universal Clipboard)
 * npm run pair -- --rotate          issue a new token (signs out every device)
 * npm run pair -- --url https://x   use a specific URL instead of auto-detecting Tailscale
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const config = loadConfig();

  if (args.includes('--rotate')) {
    config.token = generateToken();
    saveConfig(config);
    console.log('New token issued. Restart the server; all devices must pair again.\n');
  }

  const urlFlag = args.indexOf('--url');
  const override = urlFlag >= 0 ? args[urlFlag + 1] : undefined;
  const urls = await pairingUrls(config, override);
  const target = urls.tailnet ?? urls.local;

  if (!urls.tailnet) {
    console.log('Tailscale not detected. This link only works on this Mac.');
    console.log(`To reach it remotely, run:  tailscale serve --bg ${config.port}\n`);
  }

  if (args.includes('--open')) {
    const file = join(relayHome, 'pair.html');
    writeFileSync(file, pairingPage(target), { mode: 0o600 });
    execFile('open', [file], (error) => {
      if (error) console.log(`Open this file in a browser: ${file}`);
    });
    console.log('Opened a page with the QR code in your browser.');
  } else {
    console.log('Scan this from the Relay app ("Scan QR code" on its pairing screen).');
    console.log('First time on a phone? Scan it with the Camera app, then Share → Add to Home Screen,');
    console.log('open Relay from the home screen, and scan again: home-screen apps pair separately.\n');
    qrcode.generate(target, { small: true });
    console.log('\nHard to scan? Run `npm run pair -- --open` for a bigger QR code in your browser.');
  }

  if (args.includes('--copy')) {
    const child = execFile('pbcopy', (error) => {
      if (!error) console.log('Pairing link copied. On your iPhone, paste it into the Relay pairing screen.');
    });
    child.stdin?.end(target);
  }

  console.log(`\n${target}\n`);
  console.log('Anyone with this link can control agents on this Mac. Keep it private.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
