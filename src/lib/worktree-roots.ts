/**
 * Worktree-aware `.rea/` root resolution — THE single seam that fixes
 * multi-stream state clobbering.
 *
 * # The problem this closes
 *
 * rea historically resolved "the root" three different ways: `rea
 * review` used the git toplevel, hook bodies used `CLAUDE_PROJECT_DIR
 * ?? cwd`, and preflight/push-gate/freeze used raw `process.cwd()`. In
 * a plain checkout the three coincide. In git WORKTREES they do not:
 * Claude Code pins `CLAUDE_PROJECT_DIR` to the main checkout while the
 * session works in a linked worktree, so gates read main's `.rea/`
 * while `rea review` writes the worktree's — and parallel sessions
 * clobber `.rea/last-review.json` in whichever root they happened to
 * agree on.
 *
 * # The model
 *
 * Every rea process resolves TWO roots:
 *
 *   - `localRoot`  — the current worktree's checkout root. Holds
 *     per-stream state: `policy.yaml` reads (checked in, versioned with
 *     the branch), `last-review.json`, `review-parity.json`,
 *     `metrics.jsonl`, serve pid/state, delegation-advisory session
 *     state, install-manifest.
 *   - `commonRoot` — the PRIMARY checkout root (the worktree whose
 *     `.git` is a directory). Holds per-REPOSITORY enforcement state:
 *     `audit.jsonl` (+ rotations + the audit lock target), `HALT` (one
 *     kill switch per repository — operator ruling 2026-07-16),
 *     `last-review.cache.json` (sha-keyed verdict reuse across
 *     streams), `fingerprints.json` (TOFU trust).
 *
 * Classification rule: ENFORCEMENT state is COMMON; forensic /
 * telemetry / process state is LOCAL.
 *
 * # The load-bearing invariant
 *
 * In a non-worktree repo `commonRoot === localRoot` and every path
 * degenerates to exactly the pre-worktree behavior — zero change for
 * the entire installed base, and the existing test suite (which passes
 * explicit `reaRoot` overrides into non-git temp dirs) is untouched.
 *
 * # Cost discipline
 *
 * The linked-worktree discriminator is `stat(<localRoot>/.git)`: a
 * DIRECTORY (or nothing) means primary checkout — zero git subprocesses
 * on the hot path; a FILE means linked worktree — exactly one
 * `git rev-parse --git-common-dir` spawn, only in that case.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export interface ReaRoots {
  /** The current worktree's checkout root (per-stream state). */
  localRoot: string;
  /** The primary checkout root (per-repository enforcement state). */
  commonRoot: string;
  /** True when localRoot is a LINKED worktree of commonRoot. */
  isLinkedWorktree: boolean;
}

/**
 * Resolve the current checkout root from `startDir`:
 * git toplevel → nearest-`.rea/` ancestor walk → `startDir` verbatim.
 *
 * The toplevel is authoritative when git answers (matches
 * `resolveRepoRoot` in src/cli/review.ts — repo-root-relative diff
 * paths and top-level `.rea/` both depend on it). The `.rea/` walk
 * covers non-git installs; the verbatim fallback covers everything
 * else (the caller's existing "treat startDir as root" behavior).
 */
export function resolveLocalRoot(startDir: string): string {
  const top = gitToplevel(startDir);
  if (top.length > 0) return top;
  let dir = path.resolve(startDir);
  // Walk up to the nearest `.rea/` (mirrors the bash rea_root()).
  for (;;) {
    if (fs.existsSync(path.join(dir, '.rea'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(startDir);
}

/**
 * Resolve the primary-checkout root for `localRoot`.
 *
 * Discriminator: `<localRoot>/.git` as a FILE marks a linked worktree
 * (its content points into the primary's `.git/worktrees/<name>`); a
 * directory (or nothing — non-git install) marks the primary checkout
 * itself, where common === local with no subprocess spawned.
 *
 * Failure posture: any git failure, or a common-dir parent that looks
 * like a BARE repository host (no `.rea/` and no `.git/` at the
 * candidate root — there is no checkout to anchor shared state in),
 * degenerates to `commonRoot = localRoot` with a one-line stderr
 * advisory. Degenerate means "per-worktree isolated", i.e. exactly the
 * pre-worktree behavior — never a crash, never a half-shared state.
 */
export function resolveCommonRoot(
  localRoot: string,
  stderrWrite: (s: string) => void = (s) => process.stderr.write(s),
): { commonRoot: string; isLinkedWorktree: boolean } {
  const degenerate = { commonRoot: localRoot, isLinkedWorktree: false };
  let dotGit: fs.Stats;
  try {
    dotGit = fs.statSync(path.join(localRoot, '.git'));
  } catch {
    return degenerate; // non-git install
  }
  if (dotGit.isDirectory()) return degenerate; // primary checkout
  if (!dotGit.isFile()) return degenerate;

  const commonDirRaw = tryGit(localRoot, ['rev-parse', '--git-common-dir']);
  if (commonDirRaw.length === 0) return degenerate;
  const commonDir = path.isAbsolute(commonDirRaw)
    ? commonDirRaw
    : path.join(localRoot, commonDirRaw);
  const candidate = path.dirname(path.resolve(commonDir));
  if (path.resolve(candidate) === path.resolve(localRoot)) return degenerate;

  // Bare-repo edge: the common dir's parent is not a checkout (no
  // `.rea/`, no `.git/`) — but before degrading, try the MAIN worktree
  // from `git worktree list` (round-33 P2: a gitfile checkout created
  // with `--separate-git-dir` keeps its metadata OUTSIDE the primary
  // checkout, so dirname(commonDir) is the external metadata parent,
  // not the checkout root; git's first listed worktree IS the main
  // one). Only when no main worktree resolves either (true bare host)
  // do we stay per-worktree and say so once.
  const looksLikeCheckout =
    fs.existsSync(path.join(candidate, '.rea')) || fs.existsSync(path.join(candidate, '.git'));
  if (!looksLikeCheckout) {
    // Round-41 P3: the PRIMARY checkout of a --separate-git-dir repo
    // also reaches here (.git is a gitfile, common dir external) — but
    // its gitfile points AT the common dir itself, while a linked
    // worktree's points under <common>/worktrees/<name>. The primary
    // IS the shared root: degenerate silently, no bogus advisory.
    try {
      const m = /^gitdir:\s*(.+)\s*$/m.exec(
        fs.readFileSync(path.join(localRoot, '.git'), 'utf8'),
      );
      const target = m?.[1]?.trim() ?? '';
      if (target.length > 0) {
        const targetAbs = path.isAbsolute(target) ? target : path.join(localRoot, target);
        if (path.resolve(targetAbs) === path.resolve(commonDir)) {
          return degenerate;
        }
      }
    } catch {
      /* unreadable gitfile — fall through to the loud degrade */
    }
    const mainWorktree = firstListedWorktree(localRoot);
    if (
      mainWorktree !== null &&
      path.resolve(mainWorktree) !== path.resolve(localRoot) &&
      (fs.existsSync(path.join(mainWorktree, '.rea')) ||
        fs.existsSync(path.join(mainWorktree, '.git')))
    ) {
      return { commonRoot: path.resolve(mainWorktree), isLinkedWorktree: true };
    }
    stderrWrite(
      `rea: linked worktree of a bare or separate-git-dir repository — the primary ` +
        `checkout is not discoverable from here (git records no back-pointer), so ` +
        `shared .rea state is unavailable; using per-worktree state at ${localRoot}\n`,
    );
    return degenerate;
  }
  // Round-2 P2: `candidate` (dirname of the common dir) merely HAVING a
  // `.git`/`.rea` does not prove it is OUR repository — a bare or
  // separate-git-dir layout can nest the metadata under an UNRELATED
  // checkout. Verify candidate's own git-common-dir resolves to the
  // SAME common dir; otherwise routing shared state (`HALT`,
  // `audit.jsonl`, verdict cache, TOFU) there would mutate a foreign
  // repo's governance. On any mismatch/uncertainty, degrade to
  // per-worktree isolation.
  const candidateCommonRaw = tryGit(candidate, ['rev-parse', '--git-common-dir']);
  if (candidateCommonRaw.length === 0) return degenerate;
  const candidateCommon = path.isAbsolute(candidateCommonRaw)
    ? candidateCommonRaw
    : path.join(candidate, candidateCommonRaw);
  // Round-5 P2: canonicalize before comparing — the same git dir reached
  // through a symlinked spelling (/var↔/private/var, symlinked checkout)
  // must compare EQUAL, else a valid shared repo falsely degrades to
  // per-worktree. Both are existing directories, so realpath resolves.
  const canonDir = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  if (canonDir(candidateCommon) !== canonDir(commonDir)) return degenerate;
  return { commonRoot: candidate, isLinkedWorktree: true };
}

/**
 * The FIRST `worktree ` entry of `git worktree list --porcelain` — the
 * main worktree per git's documented ordering. Used only on the
 * separate-git-dir fallback path; failure returns null.
 */
function firstListedWorktree(cwd: string): string | null {
  const out = tryGit(cwd, ['worktree', 'list', '--porcelain']);
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      const root = line.slice('worktree '.length).trim();
      return root.length > 0 ? root : null;
    }
  }
  return null;
}

/** Compose local + common resolution from a starting directory. */
export function resolveReaRoots(
  startDir: string,
  stderrWrite?: (s: string) => void,
): ReaRoots {
  const localRoot = resolveLocalRoot(startDir);
  const { commonRoot, isLinkedWorktree } = resolveCommonRoot(localRoot, stderrWrite);
  return { localRoot, commonRoot, isLinkedWorktree };
}

/**
 * Hook-tier resolution: the guarded candidate ladder.
 *
 *   payload `cwd` → `process.cwd()` → `CLAUDE_PROJECT_DIR`
 *
 * A candidate is accepted ONLY if its resolved localRoot actually
 * contains `.rea/` — an agent that `cd /tmp` before a tool call must
 * not drag the gates to a root with no policy, where every check would
 * silently no-op (fail-open). When no candidate qualifies, the last
 * fallback (`process.cwd()`-resolved) is returned anyway, which is
 * byte-identical to the pre-worktree hook behavior.
 *
 * Round-42 P2: `process.cwd()` (the worktree the hook physically runs in)
 * is preferred over `CLAUDE_PROJECT_DIR` for the LOCAL root when the
 * payload omits `cwd` — in a linked-worktree session Claude Code pins
 * CLAUDE_PROJECT_DIR to the PRIMARY checkout, so an env-first ladder read
 * the primary's `.rea/` state instead of the current worktree's. For a
 * plain repo env and cwd resolve to the same root, so this is a no-op.
 * (A payload `cwd` that carries `.rea/` and belongs to the session repo
 * still wins outright — most specific.)
 *
 * `explicitRoot` (the hooks' `options.reaRoot` test seam) short-
 * circuits the ladder entirely and — like today — is trusted verbatim,
 * with common resolution still applied so worktree tests can exercise
 * both roots.
 */
export function resolveHookRoots(
  payloadCwd: string | undefined,
  explicitRoot?: string,
  stderrWrite?: (s: string) => void,
): ReaRoots {
  if (explicitRoot !== undefined) {
    const { commonRoot, isLinkedWorktree } = resolveCommonRoot(explicitRoot, stderrWrite);
    return { localRoot: explicitRoot, commonRoot, isLinkedWorktree };
  }

  const hasRea = (roots: ReaRoots): boolean =>
    fs.existsSync(path.join(roots.localRoot, '.rea'));
  const tryResolve = (dir: string | undefined): ReaRoots | null => {
    if (dir === undefined || dir.length === 0) return null;
    try {
      return resolveReaRoots(dir, stderrWrite);
    } catch {
      return null;
    }
  };

  // The SESSION ANCHOR: among the candidates whose root actually carries
  // `.rea/`, process.cwd() (the worktree physically executing) is
  // preferred over CLAUDE_PROJECT_DIR for the local root (round-42 P2;
  // see the else-branch note). Round-16 P2: a stale or non-rea
  // CLAUDE_PROJECT_DIR — a renamed worktree, a direct CLI invocation from
  // elsewhere — must not eclipse a perfectly good cwd anchor; the
  // documented ladder falls all the way to cwd. When NEITHER qualifies,
  // keep the env-first RAW candidate for the historical no-install
  // fallback below.
  const envRoots = tryResolve(process.env['CLAUDE_PROJECT_DIR']);
  const cwdRoots = tryResolve(process.cwd());
  const payload = tryResolve(payloadCwd);
  // Round-42 P2: canonicalize before comparing — the same repository
  // reached through a symlinked path or macOS /var ↔ /private/var must
  // not be classified as foreign (which would pin a stale anchor).
  const canon = (dir: string): string => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  };
  const sameRepo = (a: ReaRoots, b: ReaRoots): boolean =>
    canon(a.commonRoot) === canon(b.commonRoot);
  const envQ = envRoots !== null && hasRea(envRoots) ? envRoots : null;
  const cwdQ = cwdRoots !== null && hasRea(cwdRoots) ? cwdRoots : null;
  let anchor: ReaRoots | null;
  if (envQ !== null && cwdQ !== null && !sameRepo(envQ, cwdQ)) {
    // Round-18 P1: CLAUDE_PROJECT_DIR and process.cwd() name DIFFERENT
    // rea-managed repositories. Live Claude sessions run hooks with
    // cwd = the project directory, so agreement is the norm —
    // disagreement means one side is stale (a shell that still exports
    // repo A's CLAUDE_PROJECT_DIR while genuinely working in repo B).
    // The payload breaks the tie; with no payload, the process's
    // PHYSICAL location wins — pinning enforcement to a repo the
    // invocation is not even running in would read the wrong policy
    // and misapply blocked/protected paths.
    anchor = payload !== null && hasRea(payload) && sameRepo(payload, envQ) ? envQ : cwdQ;
  } else {
    // Round-42 P2: prefer the QUALIFIED `process.cwd()` (the worktree the
    // hook is physically executing in) over `CLAUDE_PROJECT_DIR` for the
    // LOCAL root. In a linked-worktree session Claude Code pins
    // CLAUDE_PROJECT_DIR to the PRIMARY checkout while the hook process
    // runs in the worktree; a Pre/PostToolUse payload that OMITS `cwd`
    // (all parsers treat it as optional) used to fall straight to the env
    // anchor and read the PRIMARY's `.rea/` state (policy, tasks, …)
    // instead of the current worktree's — the exact wrong-worktree-state
    // bug this resolver exists to prevent.
    //
    // This is a no-op for a PLAIN repo: env and cwd resolve (via the git
    // toplevel) to the SAME localRoot AND commonRoot, so `cwdQ` and `envQ`
    // are interchangeable and every downstream path is byte-identical to
    // before. `cwdQ`/`envQ` are `.rea/`-guarded, so an agent that
    // `cd /tmp` leaves `cwdQ === null` and the env anchor still wins — a
    // gate never silently no-ops. The raw (`envRoots ?? cwdRoots`) tail is
    // left env-first to preserve the historical no-install fallback order.
    anchor = cwdQ ?? envQ ?? envRoots ?? cwdRoots;
  }

  // Payload candidate — accepted only when it (a) carries `.rea/` AND
  // (b) belongs to the SAME REPOSITORY as the session anchor (identical
  // commonRoot). Round-7 P1: on a machine with several rea-managed
  // repos, an agent that `cd`s into repo B mid-session must not drag
  // repo A's gates onto B's policy — writes back into A would become
  // "outside root" and bypass the scanners. Worktrees of the SAME repo
  // share a commonRoot, so the multi-stream case still resolves the
  // worktree-local root; a payload from a FOREIGN repo falls back to
  // the anchor (the pre-0.54.0 behavior). When there is no rea-rooted
  // anchor at all (the payload names the only install in sight), the
  // payload is the session repo and is accepted.
  if (payload !== null && hasRea(payload)) {
    if (anchor === null || !hasRea(anchor)) return payload;
    if (sameRepo(payload, anchor)) {
      // Same repository — the payload worktree wins unconditionally.
      // Round-19 P1 (supersedes the round-9 sibling pin): relative
      // paths in a Bash command physically resolve against the
      // worktree the command RUNS IN, so enforcement must read that
      // worktree's policy — pinning to a sibling anchor checked
      // `package.json` against the wrong stream's blocked/protected
      // rules. The bypass round-9 worried about (absolute writes back
      // into the anchor worktree falling outside the accepted root) is
      // closed by the round-10 sibling cross-root coverage: the anchor
      // is enumerated via listSiblingWorktreeRoots and its governed
      // state matches under the strict cross-root pattern union.
      return payload;
    }
    // Foreign-repo payload — pinned to the session anchor.
  }
  if (anchor !== null && hasRea(anchor)) return anchor;

  // No candidate has `.rea/` — preserve the historical behavior of the
  // FIRST candidate (payload cwd / env / cwd order) so a repo without a
  // rea install behaves exactly as before this module existed.
  return payload ?? anchor ?? resolveReaRoots(process.cwd(), stderrWrite);
}

/**
 * Enumerate the OTHER worktree roots of the repository (round-10 P1):
 * absolute writes into a SIBLING worktree's `.rea/`/`.claude/` state
 * must be governable, so the gates normalize against these too.
 *
 * Zero-cost discriminator: `<commonRoot>/.git/worktrees/` only exists
 * when linked worktrees do — plain repos return `[]` with a single
 * stat and NO git subprocess. With worktrees present, one
 * `git worktree list --porcelain` enumerates them; failure degrades to
 * `[]` (the common-root coverage still applies).
 */
export function listSiblingWorktreeRoots(
  commonRoot: string,
  excludeRoot?: string,
): string[] {
  // Round-36 P2: the primary's `.git` may itself be a FILE (a gitfile
  // checkout — `--separate-git-dir`, absorbed submodules). Resolve the
  // real git dir by parsing the gitfile (zero spawns) before the
  // worktrees/ stat gate; a plain repo still pays a single stat.
  let gitDir = path.join(commonRoot, '.git');
  try {
    const st = fs.statSync(gitDir);
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(gitDir, 'utf8'));
      if (m === null) return [];
      const target = m[1]?.trim() ?? '';
      if (target.length === 0) return [];
      gitDir = path.isAbsolute(target) ? target : path.join(commonRoot, target);
    }
  } catch {
    return [];
  }
  if (!fs.existsSync(path.join(gitDir, 'worktrees'))) return [];
  const out = tryGit(commonRoot, ['worktree', 'list', '--porcelain']);
  if (out.length === 0) return [];
  const roots: string[] = [];
  for (const line of out.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const root = line.slice('worktree '.length).trim();
    if (root.length === 0) continue;
    if (excludeRoot !== undefined && path.resolve(root) === path.resolve(excludeRoot)) continue;
    if (path.resolve(root) === path.resolve(commonRoot)) continue;
    roots.push(root);
  }
  return roots;
}

/** The toplevel of the repository `dir` is in, or '' when it is in none. */
export function gitToplevel(dir: string): string {
  return tryGit(dir, ['rev-parse', '--show-toplevel']);
}

function tryGit(cwd: string, args: string[]): string {
  try {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 5_000 });
    if (r.status !== 0 || typeof r.stdout !== 'string') return '';
    return r.stdout.trim();
  } catch {
    return '';
  }
}
