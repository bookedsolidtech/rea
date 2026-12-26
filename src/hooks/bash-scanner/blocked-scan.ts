/**
 * Blocked-paths policy composition. Mirrors `blocked-paths-bash-gate.sh`
 * + the `_match_blocked` helper byte-for-byte:
 *
 *   - directory entry (ends with `/`): prefix match OR exact match
 *     against the bare-dir form (entry without trailing slash)
 *   - glob entry (contains `*`): convert to ERE (escape `.`, `*` → `.*`),
 *     anchored, case-insensitive
 *   - exact (case-insensitive) otherwise
 *
 * Path normalization is identical to protected-scan.ts: URL-decode,
 * backslash → slash, leading-./ strip, `..` walk-up + outside-root
 * sentinel, optional symlink-resolved form.
 *
 * Out-of-scope-of-blocked: paths outside REA_ROOT. blocked_paths is a
 * project-relative concept; an outside-root write can't match a
 * blocked_paths entry. The PROTECTED-paths gate handles outside-root
 * rejection on the protected list itself.
 */

import fs from 'node:fs';
import path from 'node:path';
import { allowVerdict, blockVerdict, type DetectedForm, type Verdict } from './verdict.js';
import type { RuleRoot } from './command-cwd.js';
import type { DetectedWrite } from './walker.js';

export interface BlockedScanContext {
  reaRoot: string;
  /**
   * Absolute directory the command runs in, when that is outside `reaRoot`.
   * The command must then ALSO pass `checkCommandFrom`; the normal scan is
   * unchanged. Absent for every ordinary call.
   */
  commandCwd?: string;
  /**
   * 0.54.0 worktree state: the COMMON (primary-checkout) root. An
   * absolute or symlinked target outside the local worktree root that
   * lands inside the common root normalizes common-relative so
   * project-relative `blocked_paths` entries still match the primary
   * checkout's files from a worktree session. Optional; absent or
   * equal-to-reaRoot = plain-checkout behavior.
   */
  commonRoot?: string;
  /** Round-10 P1: sibling worktree roots — see ProtectedScanContext. */
  siblingRoots?: readonly string[];
  /**
   * Round-57 P1: the working directory the command physically RUNS IN
   * (the hook payload's `cwd`). A relative redirect target
   * (`> ../.rea/tasks.jsonl`) resolves against the process cwd, NOT the
   * repository root — a subdirectory session can otherwise express a
   * store-write that lands OUTSIDE `reaRoot` when joined repo-root-relative
   * and slips the scan. When provided (and different from `reaRoot`), each
   * relative target is additionally resolved against this base. `reaRoot`
   * remains a resolution base unconditionally, so an existing repo-root-
   * relative or absolute match is never weakened. Absent → reaRoot-only
   * (plain behavior; every existing caller that omits it is byte-identical).
   */
  cwd?: string;
  /** This scan applies a nested project's rules; `reaRoot` is that project. */
  nested?: boolean;
  blockedPaths: readonly string[];
  /**
   * Round-11 P1: loader for ANOTHER root's blocked_paths. When a target
   * normalizes into the primary checkout or a sibling worktree, the
   * match runs against the UNION of the caller's list and the TARGET
   * stream's own policy — a looser branch must not write a path that
   * the target's branch blocks. Absent → caller's list only (plain
   * checkouts; behavior unchanged).
   */
  blockedPathsForRoot?: (root: string) => readonly string[];
}

interface BlockedNormalized {
  pathLc: string;
  /** The root the relative form was derived against (cross-root cases). */
  rootUsed?: string;
  /** Root the SYMLINK-RESOLVED form crossed into, when different. */
  resolvedRootUsed?: string;
  outsideRoot: boolean;
  expansion: boolean;
  original: string;
  resolvedLc: string | null;
}

function normalizeTarget(
  reaRoot: string,
  raw: string,
  form?: DetectedForm,
  commonRoot?: string,
  siblingRoots?: readonly string[],
  relBase?: string,
  nested?: boolean,
): BlockedNormalized {
  let t = raw;
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) t = t.slice(1, -1);
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) t = t.slice(1, -1);

  // Codex round 1 F-15: strip backslash-escapes prefixing path chars.
  t = stripBashBackslashEscapes(t);

  // Codex round 1 F-16: ANSI-C $'…' quoting → dynamic.
  if (t.startsWith("$'") || t.includes("$'")) {
    return {
      pathLc: '__rea_unresolved_expansion__',
      outsideRoot: false,
      expansion: true,
      original: raw,
      resolvedLc: null,
    };
  }

  if (t.includes('$') || t.includes('`')) {
    return {
      pathLc: '__rea_unresolved_expansion__',
      outsideRoot: false,
      expansion: true,
      original: raw,
      resolvedLc: null,
    };
  }

  // Codex round 1 F-14: glob metachars in REDIRECT targets → dynamic.
  // See protected-scan.ts::normalizeTarget for the rationale on
  // scoping this to redirect-form only.
  if (form === 'redirect' && containsGlobMetachar(t)) {
    return {
      pathLc: '__rea_unresolved_expansion__',
      outsideRoot: false,
      expansion: true,
      original: raw,
      resolvedLc: null,
    };
  }

  // Codex round 1 F-24: tilde expansion → dynamic.
  if (t === '~' || t.startsWith('~/') || t.startsWith('~')) {
    return {
      pathLc: '__rea_unresolved_expansion__',
      outsideRoot: false,
      expansion: true,
      original: raw,
      resolvedLc: null,
    };
  }

  let normalized = t;
  try {
    normalized = decodeURIComponent(t);
  } catch {
    normalized = t;
  }
  normalized = normalized.replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }

  let abs = normalized;
  if (!abs.startsWith('/')) {
    // Round-57 P1: resolve a RELATIVE target against the caller-supplied base
    // (the command's cwd) when given, else the repository root — the historical
    // default. Membership + cross-root derivation below still key off reaRoot /
    // commonRoot / siblings, so only the STARTING directory of a relative join
    // changes; an absolute target never reaches here.
    abs = path.join(relBase ?? reaRoot, abs);
  }
  let collapsed = collapseDotDot(abs);
  if (nested === true && !isInsideRoot(collapsed, reaRoot)) {
    // A link elsewhere in the repository can lead into the nested project, as
    // node_modules/<name> does in a workspace. `reaRoot` is a real path here.
    const real = resolveSymlinksWalkUp(collapsed);
    if (typeof real === 'string' && isInsideRoot(real, reaRoot)) collapsed = real;
  }
  let effectiveRoot = reaRoot;
  if (!isInsideRoot(collapsed, reaRoot)) {
    // 0.54.0 round-5 P1: a target outside the LOCAL root that lands
    // inside the COMMON (primary-checkout) root matches blocked_paths
    // common-relative — `> "$PRIMARY/package.json"` from a worktree is
    // the same governed file.
    const crossRoots = [
      ...(commonRoot !== undefined && commonRoot !== reaRoot ? [commonRoot] : []),
      ...(siblingRoots ?? []),
    ];
    // Round-3 P2 (parity with protected-scan round-45): a target
    // reaching a cross root through an alias (macOS /var↔/private/var
    // or a symlinked checkout path) won't match lexically, so
    // canonicalize and test membership on the realpath'd form too —
    // otherwise the write is treated as outside-root and blocked_paths
    // is skipped for a file that actually lands in the governed repo.
    const collapsedCanon = ((): string | null => {
      const r = resolveSymlinksWalkUp(collapsed);
      return r !== null && r !== SYMLINK_DYNAMIC_SENTINEL ? r : null;
    })();
    let crossHit: string | undefined;
    let matchedCanon = false;
    for (const r of crossRoots) {
      if (r === reaRoot) continue;
      if (isInsideRoot(collapsed, r)) {
        crossHit = r;
        break;
      }
      const rc = realpathSafe(r) ?? r;
      if (collapsedCanon !== null && isInsideRoot(collapsedCanon, rc)) {
        crossHit = r;
        matchedCanon = true;
        break;
      }
    }
    if (crossHit !== undefined) {
      if (matchedCanon) {
        // Derive the relative form from the canonical pair so the
        // downstream `collapsed.slice(effectiveRoot)` is coherent.
        collapsed = collapsedCanon as string;
        effectiveRoot = realpathSafe(crossHit) ?? crossHit;
      } else {
        effectiveRoot = crossHit;
      }
    } else {
      // blocked_paths is project-relative; an outside-root write can't
      // match. Return a non-matching sentinel form that the matcher
      // ignores — same posture as the bash hook's "outside root → exit 0".
      return {
        pathLc: `__outside_root_allowed:${collapsed.toLowerCase()}`,
        outsideRoot: true,
        expansion: false,
        original: raw,
        resolvedLc: null,
      };
    }
  }
  const projectRelative =
    collapsed === effectiveRoot ? '' : collapsed.slice(effectiveRoot.length + 1);
  const inputHadTrailingSlash = normalized.endsWith('/');
  const pathLc = (
    inputHadTrailingSlash && projectRelative.length > 0 && !projectRelative.endsWith('/')
      ? projectRelative + '/'
      : projectRelative
  ).toLowerCase();

  let resolvedLc: string | null = null;
  let resolvedRootCross: string | null = null;
  try {
    const resolved = resolveSymlinksWalkUp(collapsed);
    if (resolved === SYMLINK_DYNAMIC_SENTINEL) {
      // Codex round 2 R2-2: cycle / depth-cap → refuse on uncertainty.
      return {
        pathLc: '__rea_unresolved_expansion__',
        outsideRoot: false,
        expansion: true,
        original: raw,
        resolvedLc: null,
      };
    }
    if (resolved !== null) {
      const realRoot = realpathSafe(effectiveRoot) ?? effectiveRoot;
      let resolvedRelative: string | null = null;
      if (resolved === realRoot) resolvedRelative = '';
      else if (resolved.startsWith(realRoot + '/'))
        resolvedRelative = resolved.slice(realRoot.length + 1);
      else if (resolved.startsWith(effectiveRoot + '/'))
        resolvedRelative = resolved.slice(effectiveRoot.length + 1);
      else {
        // Rounds 5+10: symlink resolved INTO the primary checkout or a
        // sibling worktree — derive the cross-root-relative form.
        // Round-17 P2: when the LEXICAL hit was cross-root
        // (effectiveRoot !== reaRoot), a symlink there may bridge BACK
        // into the local worktree — include the local root so
        // `cp x <primary>/bridge/package.json` still matches a local
        // `blocked_paths: ["package.json"]` via the resolved form.
        const crossRootsSym = [
          ...(effectiveRoot !== reaRoot ? [reaRoot] : []),
          ...(commonRoot !== undefined && commonRoot !== effectiveRoot ? [commonRoot] : []),
          ...(siblingRoots ?? []),
        ];
        for (const cross of crossRootsSym) {
          if (cross === effectiveRoot) continue;
          const realCross = realpathSafe(cross) ?? cross;
          if (resolved === realCross) resolvedRelative = '';
          else if (resolved.startsWith(realCross + '/'))
            resolvedRelative = resolved.slice(realCross.length + 1);
          else if (resolved.startsWith(cross + '/'))
            resolvedRelative = resolved.slice(cross.length + 1);
          if (resolvedRelative !== null) {
            resolvedRootCross = cross;
            break;
          }
        }
      }
      if (resolvedRelative !== null) {
        const candidate = resolvedRelative.toLowerCase();
        if (candidate !== pathLc) resolvedLc = candidate;
      }
    }
  } catch {
    /* best-effort */
  }

  return {
    pathLc,
    outsideRoot: false,
    expansion: false,
    original: raw,
    resolvedLc,
    ...(effectiveRoot !== reaRoot ? { rootUsed: effectiveRoot } : {}),
    ...(resolvedRootCross !== null ? { resolvedRootUsed: resolvedRootCross } : {}),
  };
}

function collapseDotDot(absPath: string): string {
  const parts = absPath.split('/');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '' || p === '.') continue;
    if (p === '..') {
      out.pop();
    } else {
      out.push(p);
    }
  }
  return '/' + out.join('/');
}

function isInsideRoot(absPath: string, reaRoot: string): boolean {
  if (absPath === reaRoot) return true;
  const realRoot = realpathSafe(reaRoot);
  if (realRoot && absPath === realRoot) return true;
  if (absPath.startsWith(reaRoot + '/')) return true;
  if (realRoot && absPath.startsWith(realRoot + '/')) return true;
  return false;
}

function realpathSafe(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Walk to the nearest existing-or-symlink ancestor and resolve. Codex
 * round 1 F-2 — see protected-scan.ts::resolveSymlinksWalkUp for the
 * full rationale.
 *
 * Codex round 2 R2-2: same cycle-guard + depth-cap as protected-scan.
 * Returns SYMLINK_DYNAMIC_SENTINEL to signal "refuse on uncertainty".
 */
const SYMLINK_DYNAMIC_SENTINEL: unique symbol = Symbol('symlink-dynamic-blocked');
type SymlinkDynamic = typeof SYMLINK_DYNAMIC_SENTINEL;
const SYMLINK_DEPTH_CAP = 32;

function resolveSymlinksWalkUp(absPath: string): string | null | SymlinkDynamic {
  return resolveSymlinksWalkUpInner(absPath, new Set<string>(), 0);
}

function resolveSymlinksWalkUpInner(
  absPath: string,
  visited: Set<string>,
  depth: number,
): string | null | SymlinkDynamic {
  if (depth >= SYMLINK_DEPTH_CAP) return SYMLINK_DYNAMIC_SENTINEL;
  if (visited.has(absPath)) return SYMLINK_DYNAMIC_SENTINEL;
  visited.add(absPath);
  const parts = absPath.split('/').filter((p) => p.length > 0);
  for (let i = parts.length; i >= 0; i -= 1) {
    const prefix = '/' + parts.slice(0, i).join('/');
    const lstat = lstatSafe(prefix);
    if (lstat !== null) {
      if (lstat.isSymbolicLink()) {
        const linkTarget = readlinkSafe(prefix);
        if (linkTarget === null) return null;
        const linkDir = '/' + parts.slice(0, i - 1).join('/');
        const targetAbs = linkTarget.startsWith('/')
          ? linkTarget
          : path.resolve(linkDir, linkTarget);
        const recursive = resolveSymlinksWalkUpInner(targetAbs, visited, depth + 1);
        if (recursive === SYMLINK_DYNAMIC_SENTINEL) return SYMLINK_DYNAMIC_SENTINEL;
        if (recursive === null) return null;
        const tail = parts.slice(i).join('/');
        return tail.length === 0
          ? recursive
          : recursive === '/'
            ? '/' + tail
            : recursive + '/' + tail;
      }
      const real = realpathSafe(prefix);
      if (real === null) return null;
      const tail = parts.slice(i).join('/');
      if (tail.length === 0) return real;
      return real === '/' ? '/' + tail : real + '/' + tail;
    }
  }
  return null;
}

function lstatSafe(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function readlinkSafe(p: string): string | null {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

function stripBashBackslashEscapes(s: string): string {
  return s.replace(/\\([A-Za-z0-9./_~\-])/g, '$1');
}

function containsGlobMetachar(s: string): boolean {
  return /[*?[{]/.test(s);
}

/**
 * Match a normalized lowercase path against the blocked_paths list.
 * Returns the matching entry (preserving original case for the error
 * message) or null.
 */
function matchBlockedEntry(
  pathLc: string,
  blockedPaths: readonly string[],
  options?: { forceDirSemantics?: boolean },
): string | null {
  const inputHadTrailingSlash = pathLc.endsWith('/');
  const inputIsDir = inputHadTrailingSlash || (options?.forceDirSemantics ?? false);
  const inputBase = inputHadTrailingSlash ? pathLc.slice(0, -1) : pathLc;
  for (const entry of blockedPaths) {
    const entryLc = entry.toLowerCase();
    // Directory match.
    if (entryLc.endsWith('/')) {
      if (pathLc.startsWith(entryLc)) return entry;
      if (pathLc === entryLc.slice(0, -1)) return entry;
      // Codex round 1 F-7: dir-target input matches a dir-pattern
      // even when `pathLc` is `.rea` (no trailing slash) but the
      // walker flagged it as dir-target.
      if (inputIsDir && entryLc.startsWith(inputBase + '/')) return entry;
      continue;
    }
    // Glob match.
    if (entry.includes('*')) {
      const re = globToRegex(entryLc);
      if (re.test(pathLc)) return entry;
      continue;
    }
    // Exact match.
    if (pathLc === entryLc) return entry;
    // Dir-target input vs file entry inside that dir.
    if (inputIsDir && entryLc.startsWith(inputBase + '/')) return entry;
  }
  return null;
}

/**
 * Convert a glob entry to a case-insensitive anchored regex. Mirrors
 * the bash `sed` transform applied in the pre-0.23.0 hook: escape `.`,
 * convert `*` to `.*`, anchor both ends. We additionally escape every
 * other regex metacharacter so values like `[`, `(`, `+` in a
 * blocked_paths entry don't blow up at runtime.
 */
function globToRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob.charAt(i);
    if (c === '*') {
      re += '.*';
    } else if (c === '?') {
      re += '.';
    } else {
      // Escape any regex-meta characters.
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp('^' + re + '$', 'i');
}

function buildBlockReason(args: {
  entry: string;
  hitForm: string;
  detectedForm: DetectedForm;
  originalToken: string;
}): string {
  return [
    'BLOCKED PATH (bash): write denied by policy',
    '',
    `  Blocked by:      ${args.entry}`,
    `  Resolved target: ${args.hitForm}`,
    `  Original token:  ${args.originalToken}`,
    `  Detected as:     ${args.detectedForm}`,
    '',
    '  Source: .rea/policy.yaml → blocked_paths',
    '  Rule: blocked_paths entries are unreachable via Bash redirects',
    '        too — not just Write/Edit/MultiEdit. To modify, a human',
    '        must edit directly or update blocked_paths in policy.yaml.',
  ].join('\n');
}

/** The blocked_paths policy per root, for `checkCommandFrom`. */
export function blockedRuleRoots(ctx: BlockedScanContext): RuleRoot[] {
  return [ctx.reaRoot, ctx.commonRoot, ...(ctx.siblingRoots ?? [])].flatMap((dir) => {
    if (dir === undefined) return [];
    const own = dir === ctx.reaRoot ? [] : (ctx.blockedPathsForRoot?.(dir) ?? []);
    const entries = [...ctx.blockedPaths, ...own];
    return [{ dir, match: (rel) => matchBlockedEntry(rel, entries, { forceDirSemantics: true }) }];
  });
}

/**
 * A match on a policy entry is reported ahead of a target that could not be
 * resolved, whatever their order in the command: the task-store gate acts on
 * the entry and ignores the rest.
 */
export function scanForBlockedViolations(
  ctx: BlockedScanContext,
  detections: readonly DetectedWrite[],
): Verdict {
  const first = scanInOrder(ctx, detections);
  if (first.hit_pattern?.startsWith('(') !== true) return first;
  for (const d of detections) {
    const verdict = scanInOrder(ctx, [d]);
    if (verdict.verdict === 'block' && verdict.hit_pattern?.startsWith('(') !== true) {
      return verdict;
    }
  }
  return first;
}

function scanInOrder(ctx: BlockedScanContext, detections: readonly DetectedWrite[]): Verdict {
  // Round-12 P1: the empty-caller-list early exit only applies when no
  // CROSS root could contribute its own blocked_paths — a worktree with
  // `blocked_paths: []` must still refuse writes into a sibling whose
  // branch blocks the target. Plain checkouts keep the historical exit.
  const crossLookupPossible =
    ctx.blockedPathsForRoot !== undefined &&
    ((ctx.commonRoot !== undefined && ctx.commonRoot !== ctx.reaRoot) ||
      (ctx.siblingRoots !== undefined && ctx.siblingRoots.length > 0));
  if (ctx.blockedPaths.length === 0 && !crossLookupPossible) return allowVerdict();
  if (detections.length === 0) return allowVerdict();
  for (const d of detections) {
    if (d.dynamic) {
      if (d.form === 'xargs_unresolvable') {
        return blockVerdict({
          reason: [
            'BLOCKED PATH (bash): xargs destination is fed via stdin and cannot be statically resolved.',
            '',
            '  rea refuses on uncertainty against the blocked_paths policy. Rewrite without',
            '  xargs (use a loop with explicit destinations).',
          ].join('\n'),
          hitPattern: '(xargs unresolvable stdin)',
          detectedForm: d.form,
          ...(d.position.line > 0 ? { sourcePosition: d.position } : {}),
        });
      }
      if (d.form === 'nested_shell_inner') {
        return blockVerdict({
          reason: [
            'BLOCKED PATH (bash): nested-shell payload is dynamic or exceeds the recursion depth cap (8).',
            '',
            '  rea refuses on uncertainty.',
          ].join('\n'),
          hitPattern: '(nested-shell unresolvable)',
          detectedForm: d.form,
          ...(d.position.line > 0 ? { sourcePosition: d.position } : {}),
        });
      }
      // Codex round 11 F11-1 / F11-5 / F11-4: refuse-on-uncertainty
      // forms surfaced as dynamic detections. Same pattern as
      // protected-scan: each form gets its own message.
      if (d.form === 'find_exec_placeholder_unresolvable') {
        return blockVerdict({
          reason: [
            'BLOCKED PATH (bash): find -exec with `{}` placeholder targets runtime-resolved paths.',
            '',
            '  rea refuses on uncertainty.',
          ].join('\n'),
          hitPattern: '(find -exec placeholder unresolvable)',
          detectedForm: d.form,
          ...(d.position.line > 0 ? { sourcePosition: d.position } : {}),
        });
      }
      if (d.form === 'parallel_stdin_unresolvable') {
        return blockVerdict({
          reason: [
            'BLOCKED PATH (bash): parallel without `:::` reads inputs from stdin and cannot be statically resolved.',
            '',
            '  rea refuses on uncertainty.',
          ].join('\n'),
          hitPattern: '(parallel stdin unresolvable)',
          detectedForm: d.form,
          ...(d.position.line > 0 ? { sourcePosition: d.position } : {}),
        });
      }
      if (d.form === 'archive_extract_unresolvable') {
        return blockVerdict({
          reason: [
            'BLOCKED PATH (bash): archive extraction targets are unresolvable.',
            '',
            '  rea refuses on uncertainty.',
          ].join('\n'),
          hitPattern: '(archive extract unresolvable)',
          detectedForm: d.form,
          ...(d.position.line > 0 ? { sourcePosition: d.position } : {}),
        });
      }
      return blockVerdict({
        reason: [
          'BLOCKED PATH (bash): unresolved shell expansion in target.',
          '',
          `  Token:           ${d.path}`,
          `  Detected as:     ${d.form}`,
        ].join('\n'),
        hitPattern: '(dynamic target)',
        detectedForm: d.form,
        ...(d.position.line > 0 ? { sourcePosition: d.position } : {}),
      });
    }
    if (d.path.length === 0) continue;

    // Round-57 P1: resolve a RELATIVE target against every candidate base and
    // block on the FIRST that matches. `reaRoot` is always tried (the
    // historical base — an existing repo-root-relative or absolute hit is
    // never weakened); the payload `cwd` is added when the caller supplies it
    // and it differs, so a subdirectory session's cwd-relative redirect that
    // reaches the governed store (`> ../.rea/tasks.jsonl`) is caught instead of
    // being dismissed as an outside-root miss. For an absolute target the base
    // is irrelevant, so the second pass is a harmless duplicate.
    // The scan does not follow `cd`, so `cd .. && echo x > private/a.txt` is
    // caught only by the `reaRoot` base. A nested project keeps it for the same
    // reason, at the same cost: `private/a.txt` is refused in a subfolder too.
    const relBases: string[] = [ctx.reaRoot];
    if (ctx.cwd !== undefined && ctx.cwd.length > 0 && ctx.cwd !== ctx.reaRoot) {
      relBases.push(ctx.cwd);
    }
    let matched: Verdict | null = null;
    for (const relBase of relBases) {
      const norm = normalizeTarget(
        ctx.reaRoot,
        d.path,
        d.form,
        ctx.commonRoot,
        ctx.siblingRoots,
        relBase,
        ctx.nested,
      );
      if (norm.expansion) {
        // A dynamic target is base-independent — refuse on uncertainty exactly
        // as before (reaRoot is base[0], so this fires on the first pass).
        return blockVerdict({
          reason: [
            'BLOCKED PATH (bash): unresolved shell expansion in target.',
            '',
            `  Token:           ${norm.original}`,
            `  Detected as:     ${d.form}`,
          ].join('\n'),
          hitPattern: '(dynamic target)',
          detectedForm: d.form,
          ...(d.position.line > 0 ? { sourcePosition: d.position } : {}),
        });
      }
      if (norm.outsideRoot) {
        // blocked_paths is project-relative; an outside-root resolution can't
        // match against THIS base — try the next candidate base before giving
        // up on the detection.
        continue;
      }
      matched = matchNormalizedTarget(ctx, norm, d);
      if (matched !== null) break;
    }
    if (matched !== null) return matched;
  }
  return allowVerdict();
}

/**
 * Match a single normalized (in-root) target against the effective
 * blocked_paths list, returning a block `Verdict` on the logical or the
 * symlink-resolved form, or `null` for no match. Extracted (round-57 P1) so
 * the same match logic runs unchanged across each relative-resolution base.
 */
function matchNormalizedTarget(
  ctx: BlockedScanContext,
  norm: BlockedNormalized,
  d: DetectedWrite,
): Verdict | null {
  const dirOptions = d.isDirTarget === true ? { forceDirSemantics: true } : undefined;
  // Round-11 P1: cross-root targets match the UNION of the caller's
  // list and the TARGET root's own blocked_paths.
  const crossRootsHit = [
    ...(norm.rootUsed !== undefined ? [norm.rootUsed] : []),
    ...(norm.resolvedRootUsed !== undefined ? [norm.resolvedRootUsed] : []),
  ];
  const effectiveBlocked =
    crossRootsHit.length > 0 && ctx.blockedPathsForRoot !== undefined
      ? [
          ...new Set([
            ...ctx.blockedPaths,
            ...crossRootsHit.flatMap((r) => [...(ctx.blockedPathsForRoot?.(r) ?? [])]),
          ]),
        ]
      : ctx.blockedPaths;
  const logicalHit = matchBlockedEntry(norm.pathLc, effectiveBlocked, dirOptions);
  if (logicalHit !== null) {
    return blockVerdict({
      reason: buildBlockReason({
        entry: logicalHit,
        hitForm: norm.pathLc,
        detectedForm: d.form,
        originalToken: norm.original,
      }),
      hitPattern: logicalHit,
      detectedForm: d.form,
      ...(d.position.line > 0 ? { sourcePosition: d.position } : {}),
    });
  }
  if (norm.resolvedLc !== null) {
    const resolvedHit = matchBlockedEntry(norm.resolvedLc, effectiveBlocked, dirOptions);
    if (resolvedHit !== null) {
      return blockVerdict({
        reason: buildBlockReason({
          entry: resolvedHit,
          hitForm: norm.resolvedLc,
          detectedForm: d.form,
          originalToken: norm.original,
        }),
        hitPattern: resolvedHit,
        detectedForm: d.form,
        ...(d.position.line > 0 ? { sourcePosition: d.position } : {}),
      });
    }
  }
  return null;
}
