import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * Where CLIs commonly live on a Mac. Servers started from launchd, an IDE or a
 * non-login shell often have a short PATH that misses these.
 */
export function fallbackDirs(): string[] {
  return [
    join(homedir(), '.local', 'bin'), // Claude Code native installer
    join(homedir(), '.claude', 'local'), // older Claude Code local installs
    '/opt/homebrew/bin', // Homebrew on Apple Silicon
    '/usr/local/bin', // Homebrew on Intel, manual installs
    join(homedir(), '.npm-global', 'bin'),
    join(homedir(), '.bun', 'bin'),
  ];
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Full path to `command`: as given if it's a path, else from PATH, else from common install folders. */
export function resolveCommand(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (command.includes('/')) return isExecutableFile(command) ? command : undefined;
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of [...pathDirs, ...fallbackDirs()]) {
    const candidate = join(dir, command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/** True if `command` resolves on PATH, in a common install folder, or is an executable path. */
export async function commandExists(command: string): Promise<boolean> {
  return resolveCommand(command) !== undefined;
}

/** PATH with the common install folders appended, so a CLI can find its own helpers (e.g. node). */
export function augmentedPath(env: NodeJS.ProcessEnv = process.env): string {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const dir of fallbackDirs()) if (!dirs.includes(dir)) dirs.push(dir);
  return dirs.join(delimiter);
}
