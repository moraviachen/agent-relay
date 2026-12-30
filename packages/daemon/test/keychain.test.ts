import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { moveKey, storeIdentity, withKey, type DaemonConfig } from '../src/config.js';
import { KEYCHAIN_SERVICE, macKeychain, type SecurityRunner } from '../src/keychain.js';
import { generateDeviceKey } from '../src/keys.js';

const DEVICE = '01JABCDEFGHJKMNPQRSTVWXYZ0';
const OTHER = '01JZZZZZZZZZZZZZZZZZZZZZZZ';

/** Stands in for Apple's `security` tool, remembering every call. */
function fakeSecurity() {
  const items = new Map<string, string>();
  const calls: Array<{ args: string[]; input?: string }> = [];
  const run: SecurityRunner = (args, input) => {
    calls.push({ args, input });
    if (args[0] === '-i') {
      const match = /add-generic-password -U -a (\S+) -s (\S+) .* -w (\S+)\n$/.exec(input ?? '');
      if (!match) return { status: 1, stdout: '', stderr: 'bad command' };
      items.set(`${match[2]}/${match[1]}`, match[3]!);
      return { status: 0, stdout: 'security> ', stderr: '' };
    }
    const account = args[args.indexOf('-a') + 1];
    const service = args[args.indexOf('-s') + 1];
    if (args[0] === 'find-generic-password') {
      const value = items.get(`${service}/${account}`);
      return value ? { status: 0, stdout: `${value}\n`, stderr: '' } : { status: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.' };
    }
    if (args[0] === 'delete-generic-password') {
      items.delete(`${service}/${account}`);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unknown' };
  };
  return { items, calls, keychain: macKeychain(run, () => true) };
}

describe('the macOS Keychain', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'relay-keychain-'));
    path = join(dir, 'daemon.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('stores the key without ever putting it on a command line, and reads it back', () => {
    const { keychain, calls, items } = fakeSecurity();
    const key = generateDeviceKey();
    keychain.save(DEVICE, key.privateKey);
    const secret = items.get(`${KEYCHAIN_SERVICE}/${DEVICE}`)!;
    expect(secret).toBeTruthy();
    for (const call of calls) expect(call.args.join(' ')).not.toContain(secret);
    expect(calls[0]!.input).toContain(secret);
    expect(keychain.read(DEVICE)).toBe(key.privateKey);
  });

  it('refuses anything that is not a device id as the account name', () => {
    const { keychain } = fakeSecurity();
    expect(() => keychain.save('x; rm -rf ~', generateDeviceKey().privateKey)).toThrow(/not a device id/);
  });

  it('connecting on a Mac keeps the key out of daemon.json, and the daemon still gets it', () => {
    const { keychain } = fakeSecurity();
    const key = generateDeviceKey();
    const { config, warning } = storeIdentity({ relayUrl: 'https://r', deviceId: DEVICE, privateKey: key.privateKey }, { allowedWorkdirs: ['/x'] } as DaemonConfig, {
      useKeychain: true,
      keychain,
      path,
    });
    expect(warning).toBeUndefined();
    const file = readFileSync(path, 'utf8');
    expect(file).not.toContain('PRIVATE KEY');
    expect(JSON.parse(file)).toEqual({ relayUrl: 'https://r', deviceId: DEVICE, keyStore: 'keychain', allowedWorkdirs: ['/x'] });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(withKey(config, keychain).privateKey).toBe(key.privateKey);
  });

  it('falls back to the file, saying why, when the Keychain refuses', () => {
    const broken = macKeychain(() => ({ status: 1, stdout: '', stderr: 'User interaction is not allowed.' }), () => true);
    const key = generateDeviceKey();
    const { config, warning } = storeIdentity({ relayUrl: 'https://r', deviceId: DEVICE, privateKey: key.privateKey }, undefined, {
      useKeychain: true,
      keychain: broken,
      path,
    });
    expect(warning).toMatch(/Kept the key in daemon.json: .*User interaction is not allowed/);
    expect(config.privateKey).toBe(key.privateKey);
    expect(config.keyStore).toBeUndefined();
  });

  it('removes the old key from the Keychain when connecting as a new device', () => {
    const { keychain, items } = fakeSecurity();
    storeIdentity({ relayUrl: 'https://r', deviceId: OTHER, privateKey: generateDeviceKey().privateKey }, undefined, { useKeychain: true, keychain, path });
    const old = JSON.parse(readFileSync(path, 'utf8')) as DaemonConfig;
    storeIdentity({ relayUrl: 'https://r', deviceId: DEVICE, privateKey: generateDeviceKey().privateKey }, old, { useKeychain: true, keychain, path });
    expect([...items.keys()]).toEqual([`${KEYCHAIN_SERVICE}/${DEVICE}`]);
  });

  it('moves an existing key into the Keychain and back', () => {
    const { keychain, items } = fakeSecurity();
    const key = generateDeviceKey();
    const inFile: DaemonConfig = { relayUrl: 'https://r', deviceId: DEVICE, privateKey: key.privateKey };
    const moved = moveKey(inFile, true, { keychain, path });
    expect(moved).toEqual({ relayUrl: 'https://r', deviceId: DEVICE, keyStore: 'keychain' });
    expect(readFileSync(path, 'utf8')).not.toContain('PRIVATE KEY');
    const back = moveKey(moved, false, { keychain, path });
    expect(back.privateKey).toBe(key.privateKey);
    expect(items.size).toBe(0);
  });

  it('says what to do when the key is gone from the Keychain', () => {
    const { keychain } = fakeSecurity();
    expect(() => withKey({ relayUrl: 'https://r', deviceId: DEVICE, keyStore: 'keychain' }, keychain)).toThrow(/connect again/);
  });
});
