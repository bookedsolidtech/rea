/**
 * The rules of one project applied to a command that runs in another.
 *
 * `_shim_session_check` (`hooks/_lib/shim-runtime.sh`) uses this when a nested
 * project has no CLI of its own and borrows the session project's. The session
 * project's rules must then also hold for a command whose directory, links and
 * relative paths belong to the nested project.
 *
 * Working out where an arbitrary shell command writes from there is not
 * feasible, so this does not try. A command with a detected write passes only
 * in a form simple enough to be certain about; everything else is refused.
 * Without this check the call has no usable CLI and is refused anyway.
 *
 * It only adds refusals: the normal scan still runs afterwards.
 */

import fs from 'node:fs';
import path from 'node:path';
import mvdanSh, { type BashFile, type BashNode } from 'mvdan-sh';
import { blockVerdict, type Verdict } from './verdict.js';
import type { DetectedWrite } from './walker.js';

const { syntax } = mvdanSh;

/** `hit_pattern` of a refusal that is not a match on a specific rule. */
export const COMMAND_CWD_REFUSED = '(not a simple write)';

/** Rules that apply below `dir`; `match` gets a lowercase relative path. */
export interface RuleRoot {
  dir: string;
  match: (relative: string) => string | null;
}

/**
 * Every character a simple command may contain. No quote, backslash, glob,
 * brace, `~`, `$`, backtick, parenthesis, `<`, `!`, `#`, `^`, control or
 * non-ASCII character: with those gone, a word is its own literal text.
 */
const PLAIN_TEXT = /^[A-Za-z0-9 \t\n_./:=,@+>|&;-]*$/;

/** Commands joined by `;`, `&&`, `||`, `|` or a newline, with redirects. */
const PLAIN_NODES = new Set(['File', 'Stmt', 'BinaryCmd', 'CallExpr', 'Word', 'Lit', 'Redirect']);

/** Every argument is taken as a path it may write. */
const WRITERS = new Set(['mkdir', 'touch', 'tee']);

/**
 * Commands with no option that writes a file, starts a program, changes
 * directory or creates a link. Anything able to change what a path means
 * (`ln`, `mv`, `cp`, `rm`, `tar`, `git`, a package manager) is absent.
 */
const READERS = new Set([
  'cat',
  'echo',
  'grep',
  'head',
  'ls',
  'printf',
  'pwd',
  'tail',
  'true',
  'wc',
]);

/** A redirect to a file. Unlike the walker, it also takes `N-` for a file name. */
const FILE_REDIRECT = />&\s*(?!(?:\d+|-)(?:[\s;|&)]|$))/;

class Refusal extends Error {}

function list(v: unknown): BashNode[] {
  return Array.isArray(v) ? (v as BashNode[]) : [];
}

function literal(word: unknown): string {
  const parts = list((word as BashNode | null | undefined)?.['Parts']);
  const value = parts.length === 1 ? parts[0]?.['Value'] : undefined;
  // zsh replaces a leading `=name` with the path of that program.
  if (typeof value !== 'string' || value === '' || value.startsWith('=')) {
    throw new Refusal('it has a word that is not plain text');
  }
  return value;
}

/** The words a simple command may write to. Throws when it is not simple. */
function writeTargets(file: BashFile, cmd: string): string[] {
  if (!PLAIN_TEXT.test(cmd)) {
    throw new Refusal('it uses quotes, variables, patterns or other special characters');
  }
  const targets: string[] = [];
  let problem: Refusal | null = null;
  syntax.Walk(file, (node: BashNode | null | undefined): boolean => {
    if (node === null || node === undefined || problem !== null) return true;
    const type = syntax.NodeType(node);
    try {
      if (!PLAIN_NODES.has(type)) throw new Refusal('it is more than a plain list of commands');
      if (type === 'Redirect') targets.push(literal(node['Word']));
      if (type === 'CallExpr') {
        const [head = '', ...args] = list(node['Args']).map(literal);
        if (WRITERS.has(head)) targets.push(...args);
        else if (!READERS.has(head)) {
          throw new Refusal(`"${head}" is not a command this check allows next to a write`);
        }
      }
    } catch (e) {
      problem = e instanceof Refusal ? e : new Refusal('it could not be read');
    }
    return true;
  });
  if (problem !== null) throw problem as Refusal;
  return targets;
}

const unresolved = (): Refusal => new Refusal('a target could not be resolved');

/**
 * Follow `target` from `/` one component at a time, as the kernel does. The
 * last path is where it really lands; before it, one per link followed.
 */
function resolve(target: string): string[] {
  const seen: string[] = [];
  const pending = target.split('/');
  let at = '/';
  while (pending.length > 0) {
    const name = pending.shift() as string;
    if (name === '' || name === '.') continue;
    if (name === '..') {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, name);
    // Special names that reach a file by something other than its path:
    // /dev/fd, /proc/self/cwd, and on macOS /.vol/<dev>/<ino> and
    // <file>/..namedfork/data.
    if (/^\/(dev|proc|\..*)$/i.test(next) || name.startsWith('..')) throw unresolved();
    let link: string | null = null;
    try {
      if (fs.lstatSync(next).isSymbolicLink()) link = fs.readlinkSync(next);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || pending.includes('..')) {
        throw unresolved();
      }
      return [...seen, path.join(next, ...pending)];
    }
    if (link === null) {
      at = next;
      continue;
    }
    if (seen.length >= 40) throw unresolved();
    seen.push(path.join(next, ...pending));
    pending.unshift(...link.split('/'));
    if (link.startsWith('/')) at = '/';
  }
  return [...seen, at];
}

function identity(p: string): string | null {
  try {
    const s = fs.statSync(p, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}

/** The rule `target` breaks. Roots are compared by identity, not spelling. */
function brokenRule(
  target: string,
  roots: ReadonlyArray<RuleRoot & { id: string }>,
): string | null {
  for (let dir = target; ; dir = path.dirname(dir)) {
    const id = identity(dir);
    for (const root of roots) {
      if (id !== root.id) continue;
      const relative = path.relative(dir, target);
      // The second form is for file systems that fold more than case.
      const hit =
        root.match(relative.toLowerCase()) ?? root.match(relative.normalize('NFKC').toLowerCase());
      if (hit !== null) return hit;
    }
    if (dir === '/') return null;
  }
}

/**
 * Block verdict when `cmd`, run in `commandCwd`, writes to something `roots`
 * protect or is not simple enough to tell. Null when it may go on to the
 * normal scan.
 */
export function checkCommandFrom(
  commandCwd: string,
  file: BashFile,
  cmd: string,
  detections: readonly DetectedWrite[],
  roots: readonly RuleRoot[],
): Verdict | null {
  const writes = detections.filter(
    (d) => d.dynamic || d.form !== 'redirect' || d.path !== '/dev/null',
  );
  if (writes.length === 0 && !FILE_REDIRECT.test(cmd)) return null;
  const refuse = (reason: string, hitPattern: string): Verdict =>
    blockVerdict({ reason, hitPattern, detectedForm: writes[0]?.form ?? 'redirect' });
  try {
    if (!path.isAbsolute(commandCwd) || identity(commandCwd) === null) throw unresolved();
    const known = roots.flatMap((r) => {
      const id = identity(r.dir);
      return id === null ? [] : [{ ...r, id }];
    });
    const words = new Set([
      ...writeTargets(file, cmd),
      ...writes.map((d) => {
        if (d.dynamic) throw unresolved();
        return d.path;
      }),
    ]);
    for (const word of words) {
      if (word === '/dev/null') continue;
      const target = word.startsWith('/') ? word : `${commandCwd}/${word}`;
      const paths = resolve(target);
      const final = paths[paths.length - 1] as string;
      const stat = fs.lstatSync(final, { throwIfNoEntry: false });
      if (stat?.isFile() === true && stat.nlink > 1) {
        throw new Refusal('a target has more than one hard link');
      }
      for (const p of [path.resolve(target), ...paths]) {
        const hit = brokenRule(p, known);
        if (hit !== null) {
          return refuse(
            `BLOCKED (bash): this write reaches a path the session project protects.\n\n` +
              `  Rule:    ${hit}\n  Target:  ${word}\n  Reaches: ${p}`,
            hit,
          );
        }
      }
    }
    return null;
  } catch (e) {
    const why = e instanceof Refusal ? e.message : 'a target could not be resolved';
    return refuse(
      `BLOCKED (bash): refused because ${why}.\n\n` +
        `  This project has no rea install of its own, so the session project's rules\n` +
        `  are applied to it, and only simple writes can be checked that way.\n` +
        `  Install rea in this project, or write with a simpler command, such as\n` +
        `  \`mkdir -p dir\` or \`echo text > file\`.`,
      COMMAND_CWD_REFUSED,
    );
  }
}
