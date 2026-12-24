/**
 * "Is this directory itself the root of a git working tree?" — answered from
 * the filesystem alone, without spawning git.
 *
 * Two callers need the same answer:
 *
 *   - `rea doctor` decides whether the git-hook checks apply.
 *   - the git-hook installers decide whether there is a `.git` to write to.
 *
 * The installers must not ask git itself. `git -C <dir>` walks UP the tree, so
 * in a plain folder nested inside another repo it answers for the PARENT, and
 * a hook installed on that answer lands in a repo the operator never named.
 */

import fs from 'node:fs';
import path from 'node:path';

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Mirrors git's own HEAD check: a ref under `refs/`, or a detached object id. */
function hasValidHead(gitDir: string): boolean {
  const head = path.join(gitDir, 'HEAD');
  try {
    // Very old git wrote HEAD as a symlink, which dangles on an unborn branch.
    if (fs.lstatSync(head).isSymbolicLink()) {
      return fs.readlinkSync(head).startsWith('refs/');
    }
    const content = fs.readFileSync(head, 'utf8');
    return /^ref:\s*refs\//.test(content) || /^[0-9a-f]{40}/i.test(content);
  } catch {
    return false;
  }
}

/**
 * True when git would accept `dir` as a git directory: a valid HEAD, plus
 * `objects/` and `refs/` (looked up in the common dir for linked worktrees).
 */
function isGitDir(dir: string): boolean {
  if (!isDirectory(dir) || !hasValidHead(dir)) return false;
  let commonDir = dir;
  try {
    commonDir = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim());
  } catch {
    // No `commondir` file — not a linked worktree.
  }
  return isDirectory(path.join(commonDir, 'objects')) && isDirectory(path.join(commonDir, 'refs'));
}

/** See `isGitRepo` in `doctor.ts` for the accepted shapes. */
export function isGitRepoRoot(baseDir: string): boolean {
  const dotGit = path.join(baseDir, '.git');
  let stat: fs.Stats;
  try {
    // statSync follows symlinks, so a `.git` symlink to a real gitdir is
    // treated like the real thing; a dangling symlink throws ENOENT.
    stat = fs.statSync(dotGit);
  } catch {
    return false;
  }
  if (stat.isDirectory()) return isGitDir(dotGit);
  if (!stat.isFile()) return false;
  // Gitlink file: `gitdir: <absolute-or-relative-path>` (linked worktree,
  // submodule, --separate-git-dir).
  let content: string;
  try {
    content = fs.readFileSync(dotGit, 'utf8');
  } catch {
    return false;
  }
  // The captured group starts at the first non-whitespace char and stops
  // before trailing whitespace. Handles CRLF and path-internal spaces.
  const target = /^gitdir:\s*(\S.*?)[ \t]*\r?$/m.exec(content)?.[1];
  if (target === undefined) return false;
  return isGitDir(path.resolve(baseDir, target));
}

/**
 * Why `baseDir` has no git hooks to manage, phrased for the operator, or
 * `null` when it is a real repo. Names a `.git` that git rejects: rea releases
 * up to 0.54.2 could create one holding only `hooks/`. We never delete it.
 */
export function describeMissingGitRepo(baseDir: string): string | null {
  if (isGitRepoRoot(baseDir)) return null;
  const dotGit = path.join(baseDir, '.git');
  try {
    fs.lstatSync(dotGit);
  } catch {
    return `.git/ not found at ${baseDir} (not a git repo)`;
  }
  return (
    `${dotGit} exists but is not a git repo (git needs a valid HEAD, objects/ and refs/). ` +
    `If it holds only hooks/, an earlier rea version created it: remove it by hand, or run \`git init\``
  );
}
