/**
 * git-dirs.mjs — where a checkout keeps its git data, read from disk instead of asked of git.
 *
 * Why: "which repository is this" was answered by spawning `git rev-parse` under a time limit.
 * With the machine at load 50–110, starting that process took over 30 s, so `make q.check` failed on
 * branches that had changed nothing near it, and the ship marker stopped for the same reason. A longer
 * limit only moves the point where that happens. The answer is in two small files: no process, no limit.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const isDirectory = (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** What git itself requires of a repository directory (gitrepository-layout). */
const isGitDir = (path) =>
  existsSync(join(path, 'HEAD')) &&
  (existsSync(join(path, 'commondir')) || (isDirectory(join(path, 'objects')) && isDirectory(join(path, 'refs'))));

/** `<dir>/.git` is the repository, or in a linked worktree a file that names it. */
function gitDirAt(dir) {
  const dotGit = join(dir, '.git');
  if (isDirectory(dotGit)) return isGitDir(dotGit) ? dotGit : null;
  if (!existsSync(dotGit)) return isGitDir(dir) ? dir : null; // bare, or inside `.git`
  const target = /^gitdir: (.+?)\s*$/.exec(readFileSync(dotGit, 'utf-8'))?.[1];
  if (!target || !isGitDir(resolve(dir, target))) throw new Error(`broken .git file: ${dotGit}`);
  return resolve(dir, target);
}

/**
 * The same answers as `git rev-parse --git-dir --git-common-dir`, as absolute paths. An exported `GIT_DIR` is
 * ignored: the question is about `cwd` (see `withoutInheritedRepository`).
 *
 * @param {string} cwd
 * @returns {{gitDir: string, commonDir: string}|null} null outside a repository, or when `cwd` does not exist
 * @throws {Error} when a `.git` file points nowhere; git calls that fatal and does not look further up
 */
export function findGitDirs(cwd) {
  if (!isDirectory(cwd)) return null;
  for (let dir = realpathSync(cwd); ; dir = dirname(dir)) {
    const gitDir = gitDirAt(dir);
    if (gitDir) {
      const common = join(gitDir, 'commondir');
      return { gitDir, commonDir: existsSync(common) ? resolve(gitDir, readFileSync(common, 'utf-8').trim()) : gitDir };
    }
    if (dir === dirname(dir)) return null;
  }
}

/**
 * The linked worktrees git has on record for the repository around `cwd`, wherever they are, without those
 * whose folder is gone.
 *
 * @param {string} cwd
 * @returns {string[]} absolute paths
 */
export function linkedWorktrees(cwd) {
  const commonDir = findGitDirs(cwd)?.commonDir;
  const records = commonDir && join(commonDir, 'worktrees');
  if (!records || !isDirectory(records)) return [];
  return readdirSync(records)
    .map((name) => join(records, name, 'gitdir'))
    .filter((record) => existsSync(record))
    .map((record) => resolve(dirname(record), readFileSync(record, 'utf-8').trim())) // relative under worktree.useRelativePaths
    .filter((dotGit) => existsSync(dotGit))
    .map((dotGit) => dirname(dotGit));
}
