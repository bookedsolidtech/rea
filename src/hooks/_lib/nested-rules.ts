/**
 * The rules of a plain folder that is its own rea project.
 *
 * `resolveHookRoots` takes the git toplevel, so a folder with its own
 * `.rea/policy.yaml` but no `.git` is governed by the project around it. Its
 * own rules must hold as well. They are only ever added: the normal check runs
 * unchanged, and a nested policy can refuse a call but never allow one.
 * Letting it take over would let an agent lift the outer rules by creating a
 * folder.
 */

import type { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { gitToplevel, resolveHookRoots, resolveLocalRoot } from '../../lib/worktree-roots.js';
import { readStdinWithTimeout } from './payload.js';

/** Set on the extra pass that applies a nested project's rules. */
export interface NestedPass {
  /** Where the call was made; relative targets belong to it. */
  cwd: string;
  /** The audit log stays with the repository. */
  auditRoot: string;
}

interface GateOptions {
  reaRoot?: string;
  commandCwd?: string;
  stdinOverride?: string | Buffer;
  nested?: NestedPass;
}

function present(p: string): boolean {
  try {
    return fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

function realDir(dir: string): string | null {
  try {
    return path.isAbsolute(dir) ? fs.realpathSync.native(dir) : null;
  } catch {
    return null;
  }
}

/** The folder a call was made from: the payload's `cwd`, else the process's. */
function callDir(payloadCwd: string): string | null {
  return realDir(payloadCwd) ?? realDir(process.cwd());
}

/** `dir` and the folders above it, nearest first. */
function lineage(dir: string): string[] {
  const parent = path.dirname(dir);
  return parent === dir ? [dir] : [dir, ...lineage(parent)];
}

/** Same marker as `rea_is_project_root` in halt-check.sh, for a plain folder. */
const hasRules = (dir: string): boolean =>
  ['policy.yaml', 'HALT'].some((f) => present(path.join(dir, '.rea', f)));

/**
 * The projects between the call and the root that governs it, nearest first,
 * without that root. Git decides what a repository is: a stray `.git` entry
 * that git ignores must not hide the folders above it. A real repository with
 * its own `.rea/` is a separate project, so the walk stops there.
 *
 * Without git, the nearest project governs, so every project above it is added.
 */
function nestedProjects(payloadCwd: string): { roots: string[]; auditRoot: string } {
  const none = { roots: [], auditRoot: '' };
  const starts = [payloadCwd, process.cwd(), process.env['CLAUDE_PROJECT_DIR'] ?? '']
    .map(realDir)
    .filter((d) => d !== null);
  // Ordinary repositories stop here, without starting git: the governing root
  // is never below the outermost `.git`, unless a project sits there too.
  const possible = starts.some((start) => {
    const dirs = lineage(start);
    const outermost = dirs.map((d) => present(path.join(d, '.git'))).lastIndexOf(true);
    return dirs.slice(0, Math.max(outermost, 0)).some(hasRules) || dirs.filter(hasRules).length > 1;
  });
  if (!possible) return none;

  const { localRoot, commonRoot } = resolveHookRoots(payloadCwd);
  const top = realDir(localRoot);
  const dirs = starts.map(lineage).find((d) => top !== null && d.includes(top));
  if (dirs === undefined || top === null) return none;
  const roots: string[] = [];
  for (const dir of dirs.slice(0, dirs.indexOf(top))) {
    const own = present(path.join(dir, '.git')) && present(path.join(dir, '.rea'));
    if (own && realDir(resolveLocalRoot(dir)) === dir) break;
    if (hasRules(dir)) roots.push(dir);
  }
  const above = dirs.slice(dirs.indexOf(top) + 1).filter(hasRules);
  if (above.length > 0 && gitToplevel(top) === '') roots.push(...above);
  return { roots, auditRoot: commonRoot };
}

/** Nested projects whose settings add to those of the governing root. */
export function nestedRuleRoots(payloadCwd: string, explicitRoot?: string): string[] {
  return explicitRoot === undefined ? nestedProjects(payloadCwd).roots : [];
}

/** The payload with a relative file path anchored to `cwd`. */
function anchored(payload: Record<string, unknown>, cwd: string): string {
  const input = payload['tool_input'];
  if (input === null || typeof input !== 'object') return JSON.stringify(payload);
  const copy: Record<string, unknown> = { ...input };
  for (const key of ['file_path', 'notebook_path']) {
    const p = copy[key];
    if (typeof p === 'string' && p !== '' && !path.isAbsolute(p)) copy[key] = `${cwd}/${p}`;
  }
  return JSON.stringify({ ...payload, tool_input: copy });
}

/**
 * Run `gate` for each nested project the call was made in, then the normal way.
 * The first refusal stands. `gate` must read its payload from `stdinOverride`.
 * When `nested` is set it must write its audit records to `nested.auditRoot`,
 * and no record that the call is allowed: only the last pass can tell.
 */
export async function withNestedRules<O extends GateOptions, R extends { exitCode: number }>(
  options: O,
  gate: (options: O) => Promise<R>,
): Promise<R> {
  // An explicit root is trusted as given, and `commandCwd` means the shell is
  // already applying one project's rules to a call made in another.
  if (options.reaRoot !== undefined || options.commandCwd !== undefined) return gate(options);
  const stdinOverride = options.stdinOverride ?? (await readStdinWithTimeout(5_000));
  const normal = (): Promise<R> => gate({ ...options, stdinOverride });

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(stdinOverride.toString()) as Record<string, unknown>;
    if (payload === null || typeof payload !== 'object') return normal();
  } catch {
    return normal(); // Nothing to add: the gate judges it.
  }
  const payloadCwd = typeof payload['cwd'] === 'string' ? payload['cwd'] : '';
  const cwd = callDir(payloadCwd);
  const { roots, auditRoot } = nestedProjects(payloadCwd);
  if (cwd === null || roots.length === 0) return normal();

  const nested = { cwd, auditRoot };
  const call = anchored(payload, cwd);
  for (const reaRoot of roots) {
    const result = await gate({ ...options, stdinOverride: call, reaRoot, nested });
    if (result.exitCode !== 0) return result;
  }
  return normal();
}
