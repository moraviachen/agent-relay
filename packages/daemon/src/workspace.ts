/**
 * Where a step runs: a fresh git worktree per attempt, checked out from the
 * job's branch, inside ~/.agent-relay/worktrees. A failed or abandoned attempt
 * never touches the branch, and cleaning up is deleting one folder.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, realpath, rm, rmdir, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { git, gitOrUndefined } from './git.js';

/** Dependency folders linked into each worktree, so tests can run there. */
const LINKED_DIRS = new Set(['node_modules', '.venv']);

export function expandHome(path: string): string {
  return path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

/** The project folder, checked against this Mac's allow-list and required to be a git repository's top. */
export async function resolveProject(projectPath: string, allowedWorkdirs: string[]): Promise<string> {
  const wanted = resolve(expandHome(projectPath));
  if (!existsSync(wanted)) throw new Error(`${projectPath} doesn't exist on this Mac`);
  const real = await realpath(wanted);
  const roots = await Promise.all(allowedWorkdirs.map(async (root) => realpath(resolve(expandHome(root))).catch(() => undefined)));
  if (!roots.some((root) => root && (real === root || real.startsWith(root + sep)))) {
    throw new Error(`${projectPath} is outside the folders this Mac allows (${allowedWorkdirs.join(', ')})`);
  }
  const top = await gitOrUndefined(real, ['rev-parse', '--show-toplevel']);
  if (!top || (await realpath(top)) !== real) throw new Error(`${projectPath} isn't the top folder of a git repository`);
  return real;
}

/** Creates the job's branch from the current HEAD the first time, and remembers where it started. */
export async function ensureBranch(repo: string, branch: string): Promise<{ tip: string; base: string }> {
  let tip = await gitOrUndefined(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (!tip) {
    const head = await gitOrUndefined(repo, ['rev-parse', '--verify', 'HEAD']);
    if (!head) throw new Error('The repository has no commits yet; make a first commit');
    await git(repo, ['branch', branch, head]);
    await git(repo, ['config', `branch.${branch}.relayBase`, head]);
    tip = head;
  }
  const base =
    (await gitOrUndefined(repo, ['config', '--get', `branch.${branch}.relayBase`])) ??
    (await git(repo, ['merge-base', `refs/heads/${branch}`, 'HEAD']));
  return { tip, base };
}

export interface Worktree {
  dir: string;
  /** Paths linked from the main checkout; never committed. */
  linked: string[];
  remove(): Promise<void>;
}

export async function addWorktree(repo: string, root: string, name: string[], commit: string): Promise<Worktree> {
  const dir = join(root, ...name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dirname(dir), { recursive: true });
  await git(repo, ['worktree', 'add', '--detach', dir, commit]);
  const linked: string[] = [];
  for (const source of await findLinkable(repo)) {
    const rel = relative(repo, source);
    const target = join(dir, rel);
    if (!existsSync(dirname(target)) || existsSync(target)) continue;
    await symlink(source, target, 'dir');
    linked.push(rel);
  }
  return {
    dir,
    linked,
    remove: async () => {
      await git(repo, ['worktree', 'remove', '--force', dir]).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
      await rmdir(dirname(dir)).catch(() => undefined); // the job's folder, once its last attempt is gone
      await git(repo, ['worktree', 'prune']).catch(() => undefined);
    },
  };
}

/** Commits everything changed in the worktree (except linked folders) and moves the branch to it. */
export async function commitAndAdvance(
  repo: string,
  worktree: Worktree,
  branch: string,
  expectedTip: string,
  message: string,
): Promise<{ committed: boolean; tip: string }> {
  const excludes = worktree.linked.map((path) => `:(exclude)${path}`);
  await git(worktree.dir, ['add', '-A', '--', '.', ...excludes]);
  const staged = await git(worktree.dir, ['diff', '--cached', '--name-only']);
  if (!staged) return { committed: false, tip: expectedTip };
  await git(worktree.dir, ['commit', '--no-verify', '-q', '-m', message]);
  const tip = await git(worktree.dir, ['rev-parse', 'HEAD']);
  // Compare-and-swap: refuses if the branch moved since this attempt started.
  await git(repo, ['update-ref', `refs/heads/${branch}`, tip, expectedTip]);
  return { committed: true, tip };
}

async function findLinkable(repo: string, dir = repo, depth = 0): Promise<string[]> {
  if (depth > 3) return [];
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name === '.git') continue;
    const path = join(dir, entry.name);
    if (LINKED_DIRS.has(entry.name)) found.push(path);
    else if (!entry.name.startsWith('.')) found.push(...(await findLinkable(repo, path, depth + 1)));
  }
  return found;
}
