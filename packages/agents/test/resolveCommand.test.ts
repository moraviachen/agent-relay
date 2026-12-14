import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('resolveCommand', () => {
  afterEach(() => vi.resetModules());

  it('finds a CLI in ~/.local/bin even when PATH does not include it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'home-'));
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    const cli = join(home, '.local', 'bin', 'fake-claude-cli');
    writeFileSync(cli, '#!/bin/sh\n');
    chmodSync(cli, 0o755);
    vi.doMock('node:os', async (orig) => ({ ...(await orig<typeof import('node:os')>()), homedir: () => home }));
    const { resolveCommand, augmentedPath } = await import('../src/util/commandExists.js');
    expect(resolveCommand('fake-claude-cli', { PATH: '/usr/bin:/bin' })).toBe(cli);
    expect(augmentedPath({ PATH: '/usr/bin' })).toContain(join(home, '.local', 'bin'));
  });

  it('prefers PATH, accepts absolute paths, and rejects missing or non-executable files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bin-'));
    const cli = join(dir, 'tool');
    writeFileSync(cli, '#!/bin/sh\n');
    chmodSync(cli, 0o755);
    const plain = join(dir, 'plain');
    writeFileSync(plain, 'x');
    const { resolveCommand } = await import('../src/util/commandExists.js');
    expect(resolveCommand('tool', { PATH: dir })).toBe(cli);
    expect(resolveCommand(cli)).toBe(cli);
    expect(resolveCommand(plain)).toBeUndefined();
    expect(resolveCommand('definitely-not-a-real-command-xyz', { PATH: dir })).toBeUndefined();
  });
});
