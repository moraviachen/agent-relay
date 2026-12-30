/**
 * Keeps the daemon's private key in the macOS Keychain instead of daemon.json.
 * Uses Apple's `security` tool: the key goes in on its standard input (never
 * on the command line, where other programs could see it) and is read back to
 * check before daemon.json stops holding it.
 */
import { spawnSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';

export const KEYCHAIN_SERVICE = 'agent-relay-daemon';
const SECURITY = '/usr/bin/security';

export type SecurityRunner = (args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };

const runSecurity: SecurityRunner = (args, input) => {
  const result = spawnSync(SECURITY, args, { input, encoding: 'utf8', timeout: 15_000 });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

export interface Keychain {
  available(): boolean;
  save(account: string, privateKeyPem: string): void;
  read(account: string): string;
  remove(account: string): void;
}

export function macKeychain(run: SecurityRunner = runSecurity, isAvailable = () => platform() === 'darwin' && existsSync(SECURITY)): Keychain {
  const read = (account: string): string => {
    checkAccount(account);
    const result = run(['find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE, '-w']);
    if (result.status !== 0 || !result.stdout.trim()) {
      throw new Error(
        `Couldn't read this machine's key from the Keychain (${result.stderr.trim() || `exit ${result.status}`}). ` +
          'If you removed it, connect again: npm run daemon -- connect <relay-url>',
      );
    }
    return toPem(result.stdout.trim());
  };
  return {
    available: isAvailable,
    read,
    save(account, privateKeyPem) {
      checkAccount(account);
      const encoded = toBase64(privateKeyPem);
      // `security -i` reads commands from stdin, so the key never appears in a process list.
      const command = `add-generic-password -U -a ${account} -s ${KEYCHAIN_SERVICE} -l "Agent Relay daemon key" -D "private key" -w ${encoded}\n`;
      const result = run(['-i'], command);
      if (result.status !== 0) throw new Error(`The Keychain refused the key: ${result.stderr.trim() || `exit ${result.status}`}`);
      let back: string;
      try {
        back = read(account);
      } catch (error) {
        throw new Error(`Saved the key but couldn't read it back: ${(error as Error).message}`);
      }
      if (toBase64(back) !== encoded) throw new Error('The key read back from the Keychain is different from the one saved.');
    },
    remove(account) {
      checkAccount(account);
      run(['delete-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE]);
    },
  };
}

/** Device ids are ULIDs: nothing that could break out of the `security -i` command line. */
function checkAccount(account: string): void {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(account)) throw new Error(`not a device id: ${account}`);
}

/** One line of base64 (PKCS#8 DER), so it fits the command `security -i` reads. */
function toBase64(pem: string): string {
  return createPrivateKey(pem).export({ format: 'der', type: 'pkcs8' }).toString('base64');
}

function toPem(base64: string): string {
  return createPrivateKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'pkcs8' })
    .export({ format: 'pem', type: 'pkcs8' })
    .toString();
}
