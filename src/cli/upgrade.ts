/**
 * G12 — `rea upgrade`.
 *
 * Classify every canonical shipped file against the consumer's installed copy
 * and the last manifest entry, then act:
 *
 *   - NEW (not in manifest, not on disk) → install the canonical version.
 *   - UNMODIFIED (on-disk SHA matches manifest SHA) → silently overwrite with
 *     canonical version. The consumer never changed it; they get updates for
 *     free.
 *   - DRIFTED (on-disk SHA ≠ manifest SHA) → interactive prompt:
 *       keep | overwrite | diff (show unified diff, then re-prompt)
 *     Non-interactive (`--yes`) defaults to KEEP (safe). `--force` defaults
 *     to OVERWRITE and skips the prompt.
 *   - REMOVED-UPSTREAM (in manifest, no longer canonical) → prompt to delete.
 *     Non-interactive defaults to SKIP; `--force` deletes.
 *
 * After processing, the manifest is rewritten + `upgraded_at`. A manifest SHA
 * always names bytes rea shipped, never a kept file's own bytes: recording
 * those would make the next run read the file as UNMODIFIED and overwrite it.
 * See `baselineSha` in `install/manifest-schema.ts`.
 *
 * Bootstrap path: if no manifest is found, every file that differs from
 * canonical is DRIFTED, because we cannot tell an old rea file from a local
 * edit. It is kept, and stays DRIFTED on later runs until the operator
 * reconciles it (`--force` or `--interactive`). The manifest gets
 * `bootstrap: true`.
 *
 * Dogfood caveat: running `rea upgrade` on this repo via a Claude Code
 * session will be blocked by `settings-protection.sh` (`.claude/hooks/*`,
 * `.claude/settings.json`, `.husky/*` all protected from Write/Edit). Invoke
 * `rea upgrade` directly from a terminal outside the Claude Code session.
 * The `rea upgrade` code itself performs writes via node `fs` calls which
 * are not hook-gated — but a Claude Code-hosted Bash invocation is. This is
 * intentional: upgrade is an authorized-human action by design.
 *
 * Security note: every on-disk mutation flows through `safeInstallFile` or
 * `safeDeleteFile` in `install/fs-safe.ts`. Path values that originate from
 * `.rea/install-manifest.json` (attacker-controllable) are validated at
 * schema-load time AND re-validated at each filesystem call. See
 * `install/fs-safe.ts` header for the full TOCTOU argument.
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import * as p from '@clack/prompts';
import { loadPolicy } from '../policy/loader.js';
import { registerProject } from '../registry/projects.js';
import { deriveProjectName } from './dash.js';
import {
  CLAUDE_MD_MANIFEST_PATH,
  SETTINGS_MANIFEST_PATH,
  enumerateCanonicalFiles,
  type CanonicalFile,
} from './install/canonical.js';
import { buildFragment, extractFragment, type ClaudeMdFragmentInput } from './install/claude-md.js';
import {
  atomicReplaceFile,
  safeDeleteFile,
  safeInstallFile,
  safeReadFile,
} from './install/fs-safe.js';
import {
  canonicalSettingsSubsetHash,
  defaultDesiredHooks,
  mergeSettings,
  pruneHookCommands,
  pruneMatcherScopedHooks,
  readSettings,
  writeSettingsAtomic,
  STALE_HOOK_COMMAND_TOKENS,
  STALE_MATCHER_SCOPED_HOOKS,
} from './install/settings-merge.js';
import { validateSettings } from '../config/settings-schema.js';
import { ensureReaGitignore } from './install/gitignore.js';
import { installPrepareCommitMsgHook } from './install/prepare-commit-msg.js';
import { installPreCommitHook } from './install/pre-commit.js';
import { installPrePushFallback } from './install/pre-push.js';
import { checkUpgradeBlockingPin, selfPinRea } from './install/self-pin.js';
import { GLOBAL_CLI_INSTALL_HINT, isTrustedGlobalTierCheckout } from './doctor.js';
import { stripLocalDepGuarded } from './migrate.js';
import { describeMissingGitRepo } from './install/git-repo.js';
import { manifestExists, readManifest, writeManifestAtomic } from './install/manifest-io.js';
import { baselineSha, type InstallManifest, type ManifestEntry } from './install/manifest-schema.js';
import { realPathOrSelf, sha256OfBuffer, sha256OfFile } from './install/sha.js';
import { describeSkillLink, findSkillLinks, linkedSkillFiles } from './install/skill-links.js';
import { err, getPkgVersion, log, warn } from './utils.js';

export interface UpgradeOptions {
  dryRun?: boolean | undefined;
  yes?: boolean | undefined;
  force?: boolean | undefined;
  /**
   * 0.53.0 GLOBAL-FIRST — `--pin` opt-in. `rea upgrade` no longer self-pins
   * by default (the global rea CLI tier governs). When `true`, add
   * `@bookedsolid/rea` to `devDependencies` on a no-existing-pin checkout for
   * a hermetic local install. Default = NO pin. Existing pins are untouched.
   */
  pin?: boolean | undefined;
  /**
   * 0.53.0 UX INVERSION — `--interactive`. By default `rea upgrade` applies
   * ALL rea-managed changes non-interactively (new + auto-update + delete
   * removed-upstream) and REPORTS operator-modified (drifted) files without
   * prompting or clobbering them. `--interactive` restores the pre-0.53.0
   * per-file keep/overwrite prompt for drifted / removed-upstream files, and
   * enables the post-upgrade "strip the local dep?" offer. Default = false.
   */
  interactive?: boolean | undefined;
  /**
   * Test seam (0.53.0) — override the trusted-global-tier predicate so the
   * self-pin messaging can be exercised without a real `~/.rea`. Production
   * NEVER sets this; the default consults `isTrustedGlobalTierCheckout`
   * (passwd-derived home, env-immune). NO CLI flag exposes it.
   */
  trustedGlobalTierProbe?: ((baseDir: string) => boolean) | undefined;
  /**
   * Test seam (0.53.0) — override the "usable global tier (ignoring local)"
   * predicate used by the interactive strip-offer's brick-safety gate
   * (`stripLocalDepGuarded`). Production NEVER sets this; the default consults
   * `isGlobalTierUsableIgnoringLocal`. NO CLI flag exposes it.
   */
  globalTierProbe?: ((baseDir: string) => boolean) | undefined;
}

// ---------------------------------------------------------------------------
// 0.11.0 policy migration
// ---------------------------------------------------------------------------

/**
 * Strip 0.10.x review.* fields that 0.11.0 rejects at schema load, and
 * backfill `concerns_blocks: true` if the `review:` block exists without
 * it. Writes a timestamped backup to `.rea/policy.yaml.bak-<ts>` before
 * mutating.
 *
 * Surgical text rewrite, not YAML round-trip. YAML round-tripping loses
 * comments and reformats quoting; operators care about their comments.
 * Line-by-line deletion of the two removed keys keeps every other line
 * byte-identical. This is safe because the keys we strip are simple
 * scalars (`cache_max_age_seconds: 3600`, `allow_skip_in_ci: false`) that
 * cannot span multiple lines in any reasonable policy file.
 */
async function migrateReviewPolicyFor0110(
  resolvedRoot: string,
  opts: { dryRun: boolean },
): Promise<void> {
  const policyPath = path.join(resolvedRoot, '.rea', 'policy.yaml');
  let raw: string;
  try {
    raw = await fsPromises.readFile(policyPath, 'utf8');
  } catch {
    return; // no policy to migrate
  }

  const lines = raw.split(/\r?\n/);
  const REVIEW_RE = /^review:\s*(?:#.*)?$/;
  const REMOVED_KEY_RE = /^(\s+)(cache_max_age_seconds|allow_skip_in_ci):\s*\S.*$/;
  const INDENT_RE = /^(\s+)\S/;

  let reviewStart = -1;
  let reviewIndent = '';
  const linesToDrop = new Set<number>();
  let hasConcernsBlocks = false;
  let reviewChildIndent = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (reviewStart < 0 && REVIEW_RE.test(line.trimEnd())) {
      reviewStart = i;
      const indentMatch = INDENT_RE.exec(line);
      reviewIndent = indentMatch?.[1] ?? '';
      continue;
    }
    if (reviewStart < 0) continue;
    // Inside the review: block as long as indent is deeper than reviewIndent.
    if (line.trim() === '') continue;
    const indentMatch = INDENT_RE.exec(line);
    const lineIndent = indentMatch?.[1] ?? '';
    if (lineIndent.length <= reviewIndent.length) {
      // Left the block.
      break;
    }
    if (reviewChildIndent.length === 0) reviewChildIndent = lineIndent;
    if (/^\s+concerns_blocks:/.test(line)) hasConcernsBlocks = true;
    if (REMOVED_KEY_RE.test(line)) {
      linesToDrop.add(i);
    }
  }

  const addConcernsBlocks = reviewStart >= 0 && !hasConcernsBlocks;
  if (linesToDrop.size === 0 && !addConcernsBlocks) return;

  const newLines: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (linesToDrop.has(i)) continue;
    newLines.push(lines[i] ?? '');
    // Append `concerns_blocks: true` right after the `review:` header line
    // when the block exists but lacks the key.
    if (i === reviewStart && addConcernsBlocks) {
      const indent = reviewChildIndent.length > 0 ? reviewChildIndent : reviewIndent + '  ';
      newLines.push(`${indent}concerns_blocks: true`);
    }
  }
  const updated = newLines.join('\n');

  const droppedSummary: string[] = [];
  if (linesToDrop.size > 0)
    droppedSummary.push(`dropped ${linesToDrop.size} removed-field line(s)`);
  if (addConcernsBlocks) droppedSummary.push('added concerns_blocks: true');

  if (opts.dryRun) {
    log(`[dry-run] would migrate .rea/policy.yaml: ${droppedSummary.join(', ')}`);
    return;
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${policyPath}.bak-${ts}`;
  await fsPromises.copyFile(policyPath, backupPath);
  await atomicReplaceFile(policyPath, updated);
  warn(
    `migrated .rea/policy.yaml for 0.11.0 (${droppedSummary.join(', ')}); backup at ${path.basename(backupPath)}`,
  );
}

type Classification =
  | { kind: 'new'; canonical: CanonicalFile; canonicalSha: string }
  | {
      kind: 'unmodified';
      canonical: CanonicalFile;
      canonicalSha: string;
      localSha: string;
      entry: ManifestEntry;
    }
  | {
      kind: 'drifted';
      canonical: CanonicalFile;
      canonicalSha: string;
      localSha: string;
      entry: ManifestEntry;
    }
  | {
      kind: 'removed-upstream';
      entry: ManifestEntry;
      /** On-disk SHA of the retired file, or null when it is already gone. */
      localSha: string | null;
      /** True when the on-disk bytes differ from the manifest hash (operator
       *  hand-edited a file rea later retired). Auto-delete must NOT clobber it. */
      localModified: boolean;
    };

/**
 * Hard cap for `showDiff` reads. Canonical files are all tiny (<64KB) but a
 * consumer could have replaced a hook with a 500MB log; refuse to slurp the
 * whole thing into memory. Above this threshold we emit a truncation notice
 * and decline to produce a diff.
 */
const DIFF_SIZE_CAP_BYTES = 256 * 1024;

/**
 * Read a consumer-side file's SHA-256 *through* the fs-safe containment
 * check. Returns `null` when the file is absent. The path here comes from
 * canonical.destRelPath (trusted, enumerated from PKG_ROOT), but we still
 * run it through `safeReadFile` so every filesystem read in upgrade is
 * uniformly symlink- and containment-guarded.
 */
async function readLocalSha(resolvedRoot: string, relPath: string): Promise<string | null> {
  const buf = await safeReadFile(resolvedRoot, relPath);
  if (buf === null) return null;
  return sha256OfBuffer(buf);
}

function showDiff(resolvedRoot: string, canonical: CanonicalFile): void {
  const dst = path.join(resolvedRoot, canonical.destRelPath);
  let localStat: fs.Stats;
  try {
    localStat = fs.statSync(dst);
  } catch {
    console.log('');
    console.log(`  (diff unavailable — ${canonical.destRelPath} disappeared)`);
    console.log('');
    return;
  }
  const canonicalStat = fs.statSync(canonical.sourceAbsPath);
  if (localStat.size > DIFF_SIZE_CAP_BYTES || canonicalStat.size > DIFF_SIZE_CAP_BYTES) {
    console.log('');
    console.log(
      `  (diff suppressed — ${canonical.destRelPath} exceeds ${DIFF_SIZE_CAP_BYTES} bytes; compare manually)`,
    );
    console.log('');
    return;
  }
  const localBytes = fs.readFileSync(dst, 'utf8');
  const canonicalBytes = fs.readFileSync(canonical.sourceAbsPath, 'utf8');
  const localLines = localBytes.split('\n');
  const canonicalLines = canonicalBytes.split('\n');
  console.log('');
  console.log(`--- local: ${canonical.destRelPath}`);
  console.log(`+++ canonical (rea v${getPkgVersion()})`);
  console.log('');
  // Minimal unified-diff-ish output: line-by-line replace. Full diff requires
  // an LCS implementation; for our purposes, showing both halves and a simple
  // line-counter is enough to let a human decide.
  const max = Math.max(localLines.length, canonicalLines.length);
  let changes = 0;
  for (let i = 0; i < max && changes < 80; i++) {
    const a = localLines[i];
    const b = canonicalLines[i];
    if (a !== b) {
      if (a !== undefined) console.log(`- ${a}`);
      if (b !== undefined) console.log(`+ ${b}`);
      changes += 1;
    }
  }
  if (changes >= 80) console.log('... (diff truncated at 80 changed lines)');
  console.log('');
}

type DriftDecision = 'keep' | 'overwrite';

async function promptDriftDecision(
  resolvedRoot: string,
  canonical: CanonicalFile,
  opts: UpgradeOptions,
): Promise<DriftDecision> {
  if (opts.force === true) return 'overwrite';
  if (opts.yes === true) return 'keep';

  while (true) {
    const choice = await p.select<'keep' | 'overwrite' | 'diff'>({
      message: `${canonical.destRelPath} — locally modified`,
      initialValue: 'keep',
      options: [
        { value: 'keep', label: 'keep', hint: 'leave your version untouched (default)' },
        {
          value: 'overwrite',
          label: 'overwrite',
          hint: `replace with canonical (rea v${getPkgVersion()})`,
        },
        { value: 'diff', label: 'diff', hint: 'show diff, then re-prompt' },
      ],
    });
    if (p.isCancel(choice)) return 'keep';
    if (choice === 'diff') {
      showDiff(resolvedRoot, canonical);
      continue;
    }
    return choice;
  }
}

async function promptRemovedDecision(
  relPath: string,
  opts: UpgradeOptions,
): Promise<'delete' | 'skip'> {
  if (opts.force === true) return 'delete';
  if (opts.yes === true) return 'skip';
  const answer = await p.select<'delete' | 'skip'>({
    message: `${relPath} — no longer shipped by rea`,
    initialValue: 'skip',
    options: [
      { value: 'skip', label: 'skip', hint: 'keep the file (default)' },
      { value: 'delete', label: 'delete', hint: 'remove it' },
    ],
  });
  if (p.isCancel(answer)) return 'skip';
  return answer;
}

/** `linked` files are left out entirely, so they are neither touched nor recorded. */
async function classifyFiles(
  resolvedRoot: string,
  canonicalFiles: CanonicalFile[],
  manifest: InstallManifest | null,
  linked: ReadonlySet<string>,
): Promise<{ classifications: Classification[]; shaByPath: Map<string, string> }> {
  const manifestByPath = new Map<string, ManifestEntry>();
  if (manifest !== null) {
    for (const e of manifest.files) manifestByPath.set(e.path, e);
  }

  const canonicalByPath = new Map<string, CanonicalFile>();
  for (const c of canonicalFiles) canonicalByPath.set(c.destRelPath, c);

  const classifications: Classification[] = [];
  const shaByPath = new Map<string, string>();

  for (const canonical of canonicalFiles) {
    if (linked.has(canonical.destRelPath)) continue;
    const canonicalSha = await sha256OfFile(canonical.sourceAbsPath);
    shaByPath.set(canonical.destRelPath, canonicalSha);
    const localSha = await readLocalSha(resolvedRoot, canonical.destRelPath);
    const entry = manifestByPath.get(canonical.destRelPath);
    if (localSha === null) {
      classifications.push({ kind: 'new', canonical, canonicalSha });
      continue;
    }
    const baseline: ManifestEntry = {
      path: canonical.destRelPath,
      sha256: baselineSha({
        localSha,
        canonicalSha,
        prior: entry,
        earlierSha: canonical.earlierAbsPath && (await sha256OfFile(canonical.earlierAbsPath)),
      }),
      source: canonical.source,
    };
    // Local bytes equal to canonical need no write, whatever the manifest
    // says. Otherwise only a match with bytes rea recorded is UNMODIFIED.
    const kind = localSha === baseline.sha256 ? 'unmodified' : 'drifted';
    classifications.push({ kind, canonical, canonicalSha, localSha, entry: baseline });
  }

  // Removed-upstream: in manifest but not in canonical set.
  if (manifest !== null) {
    for (const entry of manifest.files) {
      if (entry.path === CLAUDE_MD_MANIFEST_PATH || entry.path === SETTINGS_MANIFEST_PATH) {
        continue; // synthetic entries handled separately
      }
      if (!canonicalByPath.has(entry.path) && !linked.has(entry.path)) {
        // P1 data-loss fix: compare on-disk bytes to the manifest hash so the
        // apply loop can PRESERVE a hand-edited retired file instead of
        // auto-deleting the operator's edits. Absent on disk → not modified.
        const localSha = await readLocalSha(resolvedRoot, entry.path);
        const localModified = localSha !== null && localSha !== entry.sha256;
        classifications.push({ kind: 'removed-upstream', entry, localSha, localModified });
      }
    }
  }

  return { classifications, shaByPath };
}

function summarize(classifications: Classification[]): {
  new_: number;
  unmodified: number;
  drifted: number;
  removedUpstream: number;
} {
  const counts = { new_: 0, unmodified: 0, drifted: 0, removedUpstream: 0 };
  for (const c of classifications) {
    if (c.kind === 'new') counts.new_ += 1;
    else if (c.kind === 'unmodified') counts.unmodified += 1;
    else if (c.kind === 'drifted') counts.drifted += 1;
    else if (c.kind === 'removed-upstream') counts.removedUpstream += 1;
  }
  return counts;
}

function readPolicyForFragment(baseDir: string): ClaudeMdFragmentInput | null {
  try {
    const policy = loadPolicy(baseDir);
    return {
      policyPath: '.rea/policy.yaml',
      profile: policy.profile,
      autonomyLevel: policy.autonomy_level,
      maxAutonomyLevel: policy.max_autonomy_level,
      blockedPathsCount: policy.blocked_paths.length,
      blockAiAttribution: policy.block_ai_attribution,
    };
  } catch {
    return null;
  }
}

async function upgradeClaudeMdFragment(
  resolvedRoot: string,
  opts: UpgradeOptions,
): Promise<{ sha: string | null; action: 'written' | 'skipped' | 'unchanged' }> {
  const fragmentInput = readPolicyForFragment(resolvedRoot);
  if (fragmentInput === null) return { sha: null, action: 'skipped' };
  const newFragment = buildFragment(fragmentInput);
  const newSha = sha256OfBuffer(newFragment);
  const claudeMdPath = path.join(resolvedRoot, 'CLAUDE.md');

  if (!fs.existsSync(claudeMdPath)) {
    if (opts.dryRun === true) return { sha: newSha, action: 'written' };
    await atomicReplaceFile(claudeMdPath, `# CLAUDE.md\n\n${newFragment}\n`);
    return { sha: newSha, action: 'written' };
  }

  const existing = await fsPromises.readFile(claudeMdPath, 'utf8');
  const currentFragment = extractFragment(existing);
  if (currentFragment === newFragment) return { sha: newSha, action: 'unchanged' };
  if (opts.dryRun === true) return { sha: newSha, action: 'written' };

  let next: string;
  if (currentFragment !== null) {
    next = existing.replace(currentFragment, newFragment);
  } else {
    // No markers present — append fragment, preserving existing file content.
    const trailer = existing.endsWith('\n') ? '' : '\n';
    next = `${existing}${trailer}\n${newFragment}\n`;
  }
  await atomicReplaceFile(claudeMdPath, next);
  return { sha: newSha, action: 'written' };
}

// STALE_HOOK_COMMAND_TOKENS and STALE_MATCHER_SCOPED_HOOKS were relocated to
// `./install/settings-merge.js` (their natural shared home, next to
// `pruneHookCommands` / `pruneMatcherScopedHooks`) so `rea init` and
// `rea upgrade` prune against ONE source of truth (codex round-47 P2). They are
// imported at the top of this file; the values and call order are unchanged.

async function upgradeSettings(
  baseDir: string,
  opts: UpgradeOptions,
): Promise<{
  sha: string;
  addedCount: number;
  skippedCount: number;
  removedCount: number;
  warnings: string[];
}> {
  const desired = defaultDesiredHooks();
  const sha = canonicalSettingsSubsetHash(desired);
  const { settings, settingsPath } = readSettings(baseDir);
  // PRUNE FIRST (remove 0.11.0-deleted hook references), THEN MERGE
  // (add any new hooks). Order matters: merging first would re-add the
  // stale entry only to have the prune re-delete it on the next line —
  // pointless work. Pruning first means the merge sees a clean baseline.
  const pruned = pruneHookCommands(settings, STALE_HOOK_COMMAND_TOKENS);
  // Matcher-scoped prune for hooks that MOVED matchers (round-24
  // billing-cap-halt Bash→*). Runs AFTER the command-token prune and BEFORE
  // the additive merge, so the merge re-adds the hook under its NEW matcher
  // against a baseline with the stale old-matcher registration already gone —
  // exactly one registration remains, no double-invocation.
  const movedPruned = pruneMatcherScopedHooks(pruned.merged, STALE_MATCHER_SCOPED_HOOKS);
  const mergeResult = mergeSettings(movedPruned.merged, desired);
  // 0.30.0 Class M — validate the merged result with the non-strict
  // schema before writing. If the merged output would fail zod parse,
  // refuse the write and leave the consumer settings untouched. This
  // matches the 0.21.1 idempotency contract: rea never produces a
  // broken settings.json — when in doubt, do nothing.
  const validation = validateSettings(mergeResult.merged);
  if (!validation.parsed) {
    throw new Error(
      `rea upgrade: refusing to write .claude/settings.json because the merged result ` +
        `fails schema validation. This is a safety guardrail — your existing file ` +
        `is unchanged. zod errors: ${validation.errors.join('; ')}`,
    );
  }
  if (opts.dryRun !== true) {
    await writeSettingsAtomic(settingsPath, mergeResult.merged);
  }
  const warnings = [...mergeResult.warnings];
  if (pruned.removedCount > 0) {
    warnings.push(
      `pruned ${pruned.removedCount} stale 0.10.x hook entr${
        pruned.removedCount === 1 ? 'y' : 'ies'
      } from .claude/settings.json (removed in 0.11.0)`,
    );
  }
  if (movedPruned.removedCount > 0) {
    warnings.push(
      `pruned ${movedPruned.removedCount} stale matcher-scoped hook registration${
        movedPruned.removedCount === 1 ? '' : 's'
      } from .claude/settings.json (billing-cap-halt.sh moved PostToolUse/Bash → PostToolUse/*)`,
    );
  }
  return {
    sha,
    addedCount: mergeResult.addedCount,
    skippedCount: mergeResult.skippedCount,
    removedCount: pruned.removedCount + movedPruned.removedCount,
    warnings,
  };
}

/** Re-hash a file we just wrote. Source and on-disk bytes should match, but
 * we record the *installed* SHA so a disk-level corruption would be visible
 * on the next run rather than papered over by the source SHA. */
async function hashInstalled(resolvedRoot: string, relPath: string): Promise<string> {
  const buf = await safeReadFile(resolvedRoot, relPath);
  if (buf === null) {
    throw new Error(`post-install verification failed: ${relPath} not readable after write`);
  }
  return sha256OfBuffer(buf);
}

function sameExceptUpgradedAt(a: InstallManifest, b: InstallManifest): boolean {
  const bare = ({ upgraded_at: _upgradedAt, ...rest }: InstallManifest): string =>
    JSON.stringify(rest);
  return bare(a) === bare(b);
}

export async function runUpgrade(options: UpgradeOptions = {}): Promise<void> {
  const baseDir = process.cwd();
  const dryRun = options.dryRun === true;
  // 0.53.0 UX INVERSION: default is NON-interactive apply-all. `--interactive`
  // restores per-file prompts + the post-upgrade dep-strip offer.
  const interactive = options.interactive === true;

  if (!fs.existsSync(path.join(baseDir, '.rea'))) {
    err('no .rea/ directory — run `rea init` first.');
    process.exit(1);
  }

  // Resolve the install root once so every filesystem op below uses a single
  // trusted anchor. `safeInstallFile` / `safeDeleteFile` / `safeReadFile` all
  // require this to enforce containment.
  const resolvedRoot = await fsPromises.realpath(baseDir);

  if (options.force === true && !dryRun) {
    warn(
      '--force: overwriting locally-modified files and deleting removed-upstream entries without prompt.',
    );
  }

  // 0.42.0 codex round 2 P2 (2026-05-16): pre-flight the merged
  // settings validation BEFORE any file writes happen. Pre-correction,
  // `upgradeSettings` ran AFTER the canonical-file write loop and only
  // then validated the merged result; throwing here meant canonical
  // hook + agent files had already been written to disk, breaking
  // `rea upgrade --check`'s implicit "preview = real" contract (the
  // check footer correctly claimed validation would refuse, but did
  // not warn that hook files would still be written first).
  //
  // Codex round 2 P2 (2026-05-16, follow-up): this MUST run before
  // `migrateReviewPolicyFor0110` as well — the 0.11.0 policy migration
  // rewrites `.rea/policy.yaml` and creates a `policy.yaml.bak-*`
  // sibling. If the pre-flight runs after that migration, the
  // "no files have been written" claim in the refusal message
  // becomes false for pre-0.11 consumers with malformed settings.
  // Ordering: pre-flight FIRST, then migration, then canonical
  // enumeration + write loop.
  //
  // The pre-flight reuses the same helpers as `upgradeSettings` —
  // `readSettings` / `pruneHookCommands` / `mergeSettings` /
  // `validateSettings` are all pure functions over existing on-disk
  // state and `defaultDesiredHooks()`, so running them twice is
  // cheap (microseconds — single JSON parse + small object merge)
  // and the second run inside `upgradeSettings` re-derives the same
  // result before writing. Atomicity guarantee: if validation fails,
  // `runUpgrade` aborts here with ZERO mutations to disk.
  {
    const desired = defaultDesiredHooks();
    const { settings: existingSettings } = readSettings(resolvedRoot);
    const pruned = pruneHookCommands(existingSettings, STALE_HOOK_COMMAND_TOKENS);
    const movedPruned = pruneMatcherScopedHooks(pruned.merged, STALE_MATCHER_SCOPED_HOOKS);
    const mergeResult = mergeSettings(movedPruned.merged, desired);
    const validation = validateSettings(mergeResult.merged);
    if (!validation.parsed) {
      throw new Error(
        `rea upgrade: refusing to start because the merged .claude/settings.json would ` +
          `fail schema validation. This is a safety guardrail — no files have been written ` +
          `(including no .rea/policy.yaml 0.11.0 migration). Your existing install is ` +
          `unchanged. zod errors: ${validation.errors.join('; ')}`,
      );
    }
  }

  // R9-P1 (codex round 9 / 0.49.0): blocking-pin pre-flight.
  //
  // When package.json pins @bookedsolid/rea to a version that does
  // NOT admit the installed CLI version (workspace:*, file:.., git
  // URLs, dist-tags, exact older pins, cross-major caret), writing
  // 0.49 hooks + policy artifacts on top creates a hook/CLI skew:
  // the bash gates resolve the older CLI from node_modules and that
  // CLI's strict policy loader rejects the new `bootstrap_allowlist:`
  // top-level key, breaking every Bash payload until the operator
  // reconciles the pin.
  //
  // The check is READ-ONLY (single package.json read) and runs
  // BEFORE every artifact-writing step:
  //   - migrateReviewPolicyFor0110 (rewrites .rea/policy.yaml)
  //   - the canonical file-write loop (hooks, agents, commands)
  //   - the dedicated selfPinRea call further below
  //   - .gitignore + prepare-commit-msg + manifest writes
  //
  // In dry-run we DESCRIBE the abort condition without exiting
  // non-zero — operators using `rea upgrade --check` get to see the
  // would-block diagnostic, then the dry-run completes normally.
  // In live mode we abort with exit 1 and the operator-facing
  // reconciliation steps.
  {
    const pinCheck = await checkUpgradeBlockingPin({
      cwd: resolvedRoot,
      cliVersion: getPkgVersion(),
      mode: 'upgrade',
    });
    if (pinCheck.kind === 'block' || pinCheck.kind === 'block-symlink') {
      // R10-P2 (codex round 10): block-symlink is the new variant —
      // package.json is a symlink and writing through it would
      // mutate a file outside the requested project tree. Handle
      // it identically to the R9-P1 block case (throw with the
      // operator-actionable reason; dry-run describes without
      // throwing).
      const dryRunHeadline =
        pinCheck.kind === 'block'
          ? `dry-run: rea upgrade WOULD refuse — pin ${JSON.stringify(pinCheck.existingRange)} ` +
            `in ${path.relative(resolvedRoot, pinCheck.packageJsonPath)} does not admit ` +
            `CLI ${pinCheck.newCliVersion}.`
          : `dry-run: rea upgrade WOULD refuse — ${path.relative(resolvedRoot, pinCheck.packageJsonPath)} ` +
            `is a symlink and rea must not mutate files outside the requested project tree.`;
      if (dryRun) {
        console.log('');
        warn(dryRunHeadline);
        for (const line of pinCheck.reason.split('\n')) {
          console.log(`    ${line}`);
        }
        console.log('');
      } else {
        // R9-P1: throw (don't process.exit) so the CLI wrapper can
        // surface the message via its standard error path AND tests
        // can assert on the thrown reason. Matches the settings
        // pre-flight (line ~588) which also throws.
        throw new Error(pinCheck.reason);
      }
    }
  }

  // 0.11.0 migration — strip removed review.* fields and backfill the new
  // concerns_blocks default. Runs before canonical file reconciliation so a
  // policy that fails strict schema load (which happens on upgrade from
  // 0.10.x the moment we re-read `.rea/policy.yaml`) is cleaned up first.
  // 0.42.0 round 2 P2 follow-up: ordered AFTER the pre-flight validation
  // above so a settings-validation refusal does not leave a half-migrated
  // .rea/policy.yaml + backup behind.
  await migrateReviewPolicyFor0110(resolvedRoot, { dryRun });

  const canonicalFiles = await enumerateCanonicalFiles();
  if (canonicalFiles.length === 0) {
    err('no canonical files found in package — is the build complete?');
    process.exit(1);
  }

  const existingManifest = manifestExists(resolvedRoot) ? await readManifest(resolvedRoot) : null;
  const isBootstrap = existingManifest === null;

  log(
    `Upgrade — target ${resolvedRoot}${dryRun ? ' (dry run)' : ''}${isBootstrap ? ' — bootstrap mode' : ''}`,
  );
  console.log('');

  const skillLinks = findSkillLinks(resolvedRoot, [
    ...canonicalFiles.map((c) => c.destRelPath),
    ...(existingManifest?.files.map((e) => e.path) ?? []),
  ]);
  const { classifications } = await classifyFiles(
    resolvedRoot,
    canonicalFiles,
    existingManifest,
    linkedSkillFiles(skillLinks),
  );
  const counts = summarize(classifications);
  console.log(
    `  ${counts.new_} new, ${counts.unmodified} auto-update, ${counts.drifted} drifted, ${counts.removedUpstream} removed-upstream`,
  );
  for (const link of skillLinks) warn(describeSkillLink(link));
  console.log('');

  const applied: Classification[] = [];
  const skipped: Classification[] = [];
  const errors: string[] = [];
  /** Absolute paths of locally modified files this run keeps. */
  const keptPaths = new Set<string>();

  const finalFileEntries: ManifestEntry[] = [];

  for (const c of classifications) {
    if (c.kind === 'new') {
      console.log(`  + ${c.canonical.destRelPath}`);
      if (!dryRun) {
        await safeInstallFile({
          srcAbsPath: c.canonical.sourceAbsPath,
          resolvedRoot,
          destRelPath: c.canonical.destRelPath,
          mode: c.canonical.mode,
        });
      }
      const installedSha = dryRun
        ? c.canonicalSha
        : await hashInstalled(resolvedRoot, c.canonical.destRelPath);
      applied.push(c);
      finalFileEntries.push({
        path: c.canonical.destRelPath,
        sha256: installedSha,
        source: c.canonical.source,
      });
    } else if (c.kind === 'unmodified') {
      if (c.canonicalSha === c.localSha) {
        // Already identical to canonical. Record the verified local SHA —
        // no write performed.
        finalFileEntries.push(c.entry);
        continue;
      }
      // Consumer file matches the OLD manifest (untouched since last install) —
      // safe to auto-update to the new canonical version.
      console.log(`  ~ ${c.canonical.destRelPath} (auto-update)`);
      if (!dryRun) {
        await safeInstallFile({
          srcAbsPath: c.canonical.sourceAbsPath,
          resolvedRoot,
          destRelPath: c.canonical.destRelPath,
          mode: c.canonical.mode,
        });
      }
      const installedSha = dryRun
        ? c.canonicalSha
        : await hashInstalled(resolvedRoot, c.canonical.destRelPath);
      applied.push(c);
      finalFileEntries.push({
        path: c.canonical.destRelPath,
        sha256: installedSha,
        source: c.canonical.source,
      });
    } else if (c.kind === 'drifted') {
      // 0.53.0 UX INVERSION: drifted = an operator hand-edited a rea-managed
      // file. DEFAULT = report + keep (never clobber operator edits), NO
      // prompt. `--force` overwrites. `--interactive` restores the per-file
      // keep/overwrite prompt. `--dry-run` previews the same decision, except
      // that it never prompts and shows the prompt's default (keep).
      let decision: DriftDecision;
      if (options.force === true) {
        decision = 'overwrite';
      } else if (interactive && !dryRun) {
        decision = await promptDriftDecision(resolvedRoot, c.canonical, options);
      } else {
        decision = 'keep';
      }
      if (decision === 'overwrite') {
        console.log(`  ~ ${c.canonical.destRelPath} (overwrite)`);
        if (!dryRun) {
          await safeInstallFile({
            srcAbsPath: c.canonical.sourceAbsPath,
            resolvedRoot,
            destRelPath: c.canonical.destRelPath,
            mode: c.canonical.mode,
          });
        }
        const installedSha = dryRun
          ? c.canonicalSha
          : await hashInstalled(resolvedRoot, c.canonical.destRelPath);
        applied.push(c);
        finalFileEntries.push({
          path: c.canonical.destRelPath,
          sha256: installedSha,
          source: c.canonical.source,
        });
      } else {
        console.log(`  · ${c.canonical.destRelPath} (kept; local modifications preserved)`);
        warn(`DRIFT: ${c.canonical.destRelPath} differs from canonical — local version kept`);
        skipped.push(c);
        keptPaths.add(path.join(resolvedRoot, c.canonical.destRelPath));
        finalFileEntries.push(c.entry);
      }
    } else if (c.kind === 'removed-upstream') {
      // 0.53.0 UX INVERSION + P1 DATA-LOSS FIX: removed-upstream = a rea-managed
      // file rea no longer ships (tracked in the manifest with a rea `source`).
      // Auto-delete is safe ONLY for a file the operator has NOT locally
      // modified. A hand-edited retired file is PRESERVED in every non-force
      // mode — the same "don't clobber operator edits" rule the drifted branch
      // applies. Decision matrix (evaluated top-to-bottom):
      //
      //   --dry-run      → same decision, previewed (never prompts, never mutates)
      //   --force        → delete (even if locally modified)
      //   --interactive  → prompt (delete/skip; default skip preserves)
      //   --yes          → skip   (script-stable: `-y` never deletes removed-upstream)
      //   locally modified → skip (operator edits win over auto-delete)
      //   default        → delete (UNMODIFIED managed retirement — the intended default)
      let decision: 'delete' | 'skip';
      if (options.force === true) {
        decision = 'delete';
      } else if (interactive) {
        decision = dryRun ? 'skip' : await promptRemovedDecision(c.entry.path, options);
      } else if (options.yes === true) {
        decision = 'skip';
      } else if (c.localModified) {
        decision = 'skip';
      } else {
        decision = 'delete';
      }
      if (decision === 'delete') {
        console.log(`  - ${c.entry.path} (${dryRun ? 'would delete' : 'deleted'}; retired by rea)`);
        if (!dryRun) {
          // Path originates from the manifest (attacker-controllable). The
          // ManifestPath zod refinement already rejected `..`, absolute
          // paths, and control chars at parse time; `safeDeleteFile` adds
          // symlink refusal + containment re-check for defence in depth.
          await safeDeleteFile(resolvedRoot, c.entry.path);
        }
        applied.push(c);
        // Drop from manifest.
      } else {
        if (c.localModified) {
          // P1: never silently drop an operator's edits to a retired file.
          console.log(
            `  · ${c.entry.path} (kept; no longer shipped BUT locally modified — preserving your edits)`,
          );
          warn(
            `REMOVED-UPSTREAM: ${c.entry.path} is no longer shipped by rea but you modified it — ` +
              `local version kept (use --force to delete).`,
          );
        } else {
          console.log(`  · ${c.entry.path} (kept; no longer shipped)`);
        }
        skipped.push(c);
        finalFileEntries.push(c.entry);
      }
    }
  }

  // Synthetic entries: settings + claude-md fragment.
  const settingsResult = await upgradeSettings(resolvedRoot, options);
  if (settingsResult.addedCount > 0) {
    console.log(
      `  ~ .claude/settings.json (${settingsResult.addedCount} hook entries added, ${settingsResult.skippedCount} already present)`,
    );
  } else {
    console.log(
      `  · .claude/settings.json (${settingsResult.skippedCount} rea entries already present)`,
    );
  }
  for (const w of settingsResult.warnings) warn(w);
  finalFileEntries.push({
    path: SETTINGS_MANIFEST_PATH,
    sha256: settingsResult.sha,
    source: 'settings',
  });

  const mdResult = await upgradeClaudeMdFragment(resolvedRoot, options);
  if (mdResult.sha !== null) {
    if (mdResult.action === 'written') console.log(`  ~ CLAUDE.md (managed fragment updated)`);
    else if (mdResult.action === 'unchanged') console.log(`  · CLAUDE.md (fragment unchanged)`);
    finalFileEntries.push({
      path: CLAUDE_MD_MANIFEST_PATH,
      sha256: mdResult.sha,
      source: 'claude-md',
    });
  }

  // 0.30.0 — install the prepare-commit-msg augmenter on upgrade too
  // (codex round 1 P1: consumers upgrading from 0.29.x to 0.30.0 would
  // not get the new husky hook unless they re-ran `rea init`). The
  // hook is a no-op when policy.attribution.co_author.enabled !== true,
  // so installing unconditionally is safe; consumers opt in by editing
  // .rea/policy.yaml. The installer's marker-classification path
  // refuses to overwrite foreign hooks — same shape as 0.13.2
  // pre-push foreign-hook handling.
  // `--dry-run` runs the same resolution with writes suppressed, so it lists
  // the hook files a real run would write.
  let plannedGitHooks = 0;
  const notARepo = describeMissingGitRepo(resolvedRoot);
  if (notARepo !== null) {
    warn(`git hooks not installed: ${notARepo}. After \`git init\`, re-run \`rea upgrade\`.`);
  } else {
    // The installers refresh on a marker match, and an edited hook can still
    // carry the markers. A file the loop above kept must stay kept.
    const keptRealPaths = new Set([...keptPaths].map((f) => realPathOrSelf(f)));
    const isKept = (f: string): boolean => keptRealPaths.has(realPathOrSelf(f));
    // Already reported by the loop above.
    const appliedPaths = new Set(
      applied.flatMap((c) =>
        c.kind === 'removed-upstream' ? [] : [path.join(resolvedRoot, c.canonical.destRelPath)],
      ),
    );
    const display = (f: string): string => {
      const rel = path.relative(resolvedRoot, f);
      return rel.startsWith('..') ? f : rel;
    };
    const reportHook = (hookPath: string, refresh: boolean, label: string): void => {
      if (dryRun) {
        if (appliedPaths.has(hookPath)) return;
        plannedGitHooks += 1;
      }
      const verb = dryRun ? `would ${refresh ? 'refresh' : 'install'}; ` : '';
      console.log(`  ${refresh ? '~' : '+'} ${display(hookPath)} (${verb}${label})`);
    };

    const pcmResult = await installPrepareCommitMsgHook(resolvedRoot, { dryRun, isKept });
    if (pcmResult.skippedForeign) {
      warn(`  · prepare-commit-msg (kept; foreign hook detected — see MIGRATING.md)`);
    }
    for (const hookPath of new Set([pcmResult.gitHook, pcmResult.huskyHook])) {
      if (hookPath !== undefined) {
        reportHook(hookPath, pcmResult.refreshed === true, 'attribution augmenter');
      }
    }
    for (const w of pcmResult.warnings) warn(w);

    // 0.54.0 — G1 spec-gate (Artifact Gates). Consumers upgrading from a pre-G1
    // install would not get the gate unless they re-ran `rea init`. The body is
    // a no-op until `policy.artifact_gates.g1_spec.mode` is opted into
    // shadow/enforce, and the installer refuses to overwrite a foreign hook.
    const preCommitResult = await installPreCommitHook({
      targetDir: resolvedRoot,
      dryRun,
      isKept,
    });
    const preCommitDecision = preCommitResult.decision;
    if (preCommitResult.written !== undefined) {
      reportHook(
        preCommitResult.written,
        preCommitDecision.action === 'refresh',
        'G1 spec-gate; no-op until policy opt-in',
      );
    } else if (
      preCommitDecision.action === 'skip' &&
      preCommitDecision.reason === 'foreign-pre-commit'
    ) {
      warn(
        `  · ${display(preCommitDecision.hookPath)} (kept; foreign hook detected — see MIGRATING.md)`,
      );
    }
    for (const w of preCommitResult.warnings) warn(w);

    // Round-55 P1 follow-up — the vanilla-git pre-push fallback lives OUTSIDE
    // `.claude/`/`.husky/`, so the reconcile loop never sees it. The installer
    // refreshes a rea-managed body (incl. legacy versions) and leaves foreign
    // hooks alone.
    const prePushResult = await installPrePushFallback({
      targetDir: resolvedRoot,
      dryRun,
      isKept,
    });
    const prePushDecision = prePushResult.decision;
    if (prePushResult.written !== undefined) {
      reportHook(prePushResult.written, prePushDecision.action === 'refresh', 'pre-push fallback');
    } else if (
      prePushDecision.action === 'skip' &&
      prePushDecision.reason === 'foreign-pre-push'
    ) {
      warn(
        `  · ${display(prePushDecision.hookPath)} (kept; foreign pre-push detected — see MIGRATING.md)`,
      );
    }
    for (const w of prePushResult.warnings) warn(w);

    // The entries above were computed before the installers ran, and an
    // installer can write a body that differs from the packaged copy.
    if (!dryRun) {
      const written = new Set(
        [
          pcmResult.gitHook,
          pcmResult.huskyHook,
          preCommitResult.written,
          prePushResult.written,
        ].flatMap((f) => (f === undefined ? [] : [realPathOrSelf(f)])),
      );
      for (const [i, entry] of finalFileEntries.entries()) {
        if (!written.has(realPathOrSelf(path.join(resolvedRoot, entry.path)))) continue;
        finalFileEntries[i] = { ...entry, sha256: await hashInstalled(resolvedRoot, entry.path) };
      }
    }
  }

  // 0.49.0 — self-heal legacy installs that pre-date `rea init`'s
  // self-pin step. Bricks-on-fresh-clone is a 0.48.x-and-earlier
  // problem; `rea upgrade` rolls forward to a healthy state by
  // re-running the same self-pin module.
  //
  // P1-1 (codex round 2): `mode: 'upgrade'` opts the upgrade path
  // into auto-bumping a managed-caret pin when the existing range
  // does not admit the new CLI minor. `^0.49.0` does NOT admit
  // `0.50.0` (npm pre-1.0 caret = tilde semantics) — without auto-
  // bump, `rea upgrade 0.50.0` would copy newer hooks against the
  // older CLI pin and recreate the hook/CLI skew this feature
  // exists to prevent. Auto-bump fires ONLY when the existing
  // range is a strict managed-caret shape (something we wrote);
  // workspace:*, file:.., git URLs, tags, exact pins, tildes, and
  // cross-major bumps all hands-off and warn+skip. See
  // src/cli/install/self-pin.ts::shouldBumpManagedCaret for the
  // gate.
  //
  // R3-P2 (codex round 3): dry-run must surface the SAME action the
  // live run would take — operators ran `rea upgrade --dry-run`,
  // saw zero pin-related output, and were surprised when the live
  // run mutated `package.json`. We now invoke `selfPinRea` in BOTH
  // dry-run and live mode; the helper's `dryRun: true` opt computes
  // the action discriminant without writing. Dry-run console output
  // uses "would" verbs so the planned vs done distinction is
  // unambiguous.
  //
  // 0.53.0: hoisted out of the block scope so the post-upgrade
  // assisted-removal offer (Part B, below) can read the resolved action.
  let selfPinResult: Awaited<ReturnType<typeof selfPinRea>>;
  {
    // 0.53.0 GLOBAL-FIRST — `rea upgrade` no longer self-pins by default.
    // A no-pin checkout is the normal healthy state; the global rea CLI
    // tier governs. `--pin` (`options.pin === true`) opts in to a hermetic
    // local pin. `trustedGlobalTier` (computed here via the SAME
    // `resolveGlobalCliTier` predicate `rea doctor` renders) only selects
    // which "skipped" summary line prints. An EXISTING pin is still
    // operator-owned and gets the managed-caret bump (skew-safety) as before.
    const trustedGlobalTier = (options.trustedGlobalTierProbe ?? isTrustedGlobalTierCheckout)(
      resolvedRoot,
    );
    selfPinResult = await selfPinRea({
      cwd: resolvedRoot,
      cliVersion: getPkgVersion(),
      mode: 'upgrade',
      dryRun,
      trustedGlobalTier,
      pin: options.pin === true,
    });
    const rel =
      selfPinResult.packageJsonPath !== null
        ? path.relative(resolvedRoot, selfPinResult.packageJsonPath)
        : null;
    if (selfPinResult.action === 'wrote' && rel !== null) {
      console.log(
        dryRun
          ? `  ~ ${rel} (would self-pin: write devDependencies["@bookedsolid/rea"] = ${selfPinResult.pinnedRange})`
          : `  ~ ${rel} (self-pin: @bookedsolid/rea@${selfPinResult.pinnedRange})`,
      );
    } else if (selfPinResult.action === 'bumped' && rel !== null) {
      // P1-1: surface the bump explicitly so the upgrade log shows
      // exactly what changed about the pin (vs the silent same-bytes
      // case which uses the dot marker).
      console.log(
        dryRun
          ? `  ~ ${rel} (would self-pin: bump @bookedsolid/rea from ${selfPinResult.existingRange ?? '?'} to ${selfPinResult.pinnedRange})`
          : `  ✓ ${rel} (self-pin: bumped @bookedsolid/rea from ${selfPinResult.existingRange ?? '?'} to ${selfPinResult.pinnedRange})`,
      );
    } else if (selfPinResult.action === 'skipped-same' && rel !== null) {
      console.log(`  · ${rel} (self-pin: already declared)`);
    } else if (selfPinResult.action === 'skipped-different') {
      // Same warn-and-skip path for both dry-run and live — the
      // operator-owned-pin posture doesn't change between modes.
      // The message itself describes the existing pin and the
      // hands-off rationale.
      warn(selfPinResult.message);
    } else if (selfPinResult.action === 'skipped-global-tier-trusted') {
      // 0.53.0 global-first — trusted global-tier checkout; no local pin.
      console.log(`  · package.json (global-first: no local pin — trusted in the global-tier registry)`);
    } else if (selfPinResult.action === 'skipped-global-default') {
      // 0.53.0 SAFETY LAYER — fires exactly when NO usable global tier was
      // found (trustedGlobalTier === false). Skipping the pin (global-first is
      // forced) with no global fallback would leave the hooks unable to resolve
      // any CLI. Warn LOUDLY + actionably (migrate + doctor carry the hard gate).
      warn(
        'global-first: no local pin written, but no usable global rea CLI was found — ' +
          `the hooks won't run until you ${GLOBAL_CLI_INSTALL_HINT}, or re-run with \`--pin\` for a local install.`,
      );
    } else if (selfPinResult.action === 'skipped-no-package-json') {
      warn(
        'self-pin skipped — no package.json found upward from target; bash gates may refuse without it',
      );
    } else if (selfPinResult.action === 'skipped-malformed-package-json') {
      warn(selfPinResult.message);
    } else if (selfPinResult.action === 'skipped-symlink-package-json') {
      // R10-P2 (codex round 10): dry-run path only. Live mode throws
      // at the symlink check; reaching this branch means the
      // pre-flight already described the block-symlink condition to
      // the operator earlier in this `rea upgrade --dry-run`
      // invocation. No additional output needed beyond the
      // already-printed pre-flight diagnostic.
    }
  }

  // BUG-010 — ensure `.gitignore` carries every runtime artifact entry. This
  // backfills older installs that predate the scaffolding in `rea init`. A
  // consumer who upgraded from 0.3.x/0.4.0 was previously seeing
  // `.rea/fingerprints.json` show up as an untracked file; this closes the
  // loop without touching operator-authored gitignore lines.
  let gitignoreWritten = false;
  if (!dryRun) {
    const gi = await ensureReaGitignore(resolvedRoot);
    gitignoreWritten = gi.action === 'created' || gi.action === 'updated';
    if (gi.action === 'created') {
      console.log(`  + ${path.relative(resolvedRoot, gi.path)} (managed block written)`);
    } else if (gi.action === 'updated') {
      console.log(
        `  ~ ${path.relative(resolvedRoot, gi.path)} (managed block ${gi.addedEntries.length} entr${gi.addedEntries.length === 1 ? 'y' : 'ies'} added)`,
      );
    } else {
      console.log(`  · ${path.relative(resolvedRoot, gi.path)} (managed block up to date)`);
    }
    for (const w of gi.warnings) warn(w);
  }

  if (dryRun) {
    console.log('');
    log('dry run — no changes written.');
    console.log(
      `  ${applied.length + plannedGitHooks} file action(s) planned, ${skipped.length} file(s) kept.`,
    );
    return;
  }

  const now = new Date().toISOString();
  const installedAt = existingManifest?.installed_at ?? now;
  // 0.18.0 helix-020 G6 fix: pre-fix the upgrade path read profile from
  // the existing manifest only — and pre-0.2.0 manifests recorded
  // `"unknown"` as a placeholder. Every subsequent `rea upgrade` then
  // re-stamped `"unknown"` forever. Authoritative source for the
  // profile is `.rea/policy.yaml`; the manifest is a derivative
  // record. Read policy first; fall back to existing manifest only
  // when policy load fails (covers the bootstrap case where the
  // manifest exists but policy is malformed).
  let profile: string;
  try {
    const livePolicy = loadPolicy(resolvedRoot);
    profile = livePolicy.profile;
  } catch {
    profile = existingManifest?.profile ?? 'unknown';
  }
  const freshManifest: InstallManifest = {
    version: getPkgVersion(),
    profile,
    installed_at: installedAt,
    upgraded_at: now,
    ...(isBootstrap ? { bootstrap: true } : {}),
    files: finalFileEntries,
  };
  // When the upgrade wrote no file and nothing but the timestamp would change,
  // keep the manifest as it is. It is a tracked file, so a new `upgraded_at`
  // alone left the tree dirty after every no-op upgrade. The writes matter on
  // their own: restoring an edited file brings back the SHA already recorded.
  const manifestUnchanged =
    existingManifest !== null &&
    applied.length === 0 &&
    mdResult.action !== 'written' &&
    settingsResult.addedCount === 0 &&
    settingsResult.removedCount === 0 &&
    !gitignoreWritten &&
    selfPinResult.action !== 'wrote' &&
    selfPinResult.action !== 'bumped' &&
    sameExceptUpgradedAt(existingManifest, freshManifest);
  const manifestPath = await writeManifestAtomic(
    resolvedRoot,
    manifestUnchanged ? existingManifest : freshManifest,
  );

  console.log('');
  log(
    `upgrade complete — ${applied.length} applied, ${skipped.length} skipped, ${errors.length} errors`,
  );
  console.log(
    `  manifest: ${path.relative(resolvedRoot, manifestPath)} (v${freshManifest.version})`,
  );
  if (isBootstrap) {
    console.log('');
    console.log('Bootstrap mode: no install manifest was found, so rea cannot tell its own older');
    console.log('files from your edits. Files that differ from this version were kept, and later');
    console.log('upgrades keep them too. To take the shipped version, run `rea upgrade --interactive`');
    console.log('(per file) or `rea upgrade --force` (all).');
  }

  // 0.53.0 Part B — assisted removal. Under global-first a local
  // `@bookedsolid/rea` dep is non-recommended. When one is present (and the
  // operator did NOT explicitly `--pin`), OFFER to strip it interactively;
  // in the default non-interactive flow just RECOMMEND `rea migrate
  // --to-global` — NEVER silently mutate a consumer's deps.
  const localDepPresent =
    options.pin !== true &&
    (selfPinResult.action === 'skipped-same' ||
      selfPinResult.action === 'bumped' ||
      selfPinResult.action === 'skipped-different');
  if (localDepPresent) {
    console.log('');
    if (interactive) {
      const strip = await p.confirm({
        message:
          'Strip the local @bookedsolid/rea dep and adopt global-first? (recommended — the global rea CLI tier governs)',
        initialValue: true,
      });
      if (!p.isCancel(strip) && strip === true) {
        // P1 #2 CONVERGENCE FIX: the interactive strip MUST go through the SAME
        // brick-safety gate as `rea migrate --to-global` (`stripLocalDepGuarded`)
        // — it refuses when no usable global tier would remain, and probes the
        // GLOBAL tier IGNORING the local install about to be removed. Calling
        // `migrateToGlobal` directly (the old code) bypassed the gate and could
        // brick the repo. `dryRun` is forwarded so a preview never writes.
        const outcome = await stripLocalDepGuarded({
          cwd: resolvedRoot,
          dryRun,
          globalTierProbe: options.globalTierProbe,
        });
        if (outcome.kind === 'refused-no-global') {
          warn(
            'cannot strip the local @bookedsolid/rea dep — no usable global rea CLI to fall ' +
              `back to. ${GLOBAL_CLI_INSTALL_HINT}, then run \`rea migrate --to-global\`. ` +
              'Your deps were NOT changed.',
          );
        } else if (outcome.kind === 'stripped' && outcome.result.action === 'removed') {
          log(
            `${dryRun ? '[dry-run] would strip' : 'stripped'} @bookedsolid/rea from ` +
              `${outcome.result.removedFrom.join(' + ')} — now global-first. ` +
              `Run your package manager's install to prune node_modules.`,
          );
        } else {
          log(outcome.result.message);
        }
      } else {
        console.log(
          '  kept the local dep. Run `rea migrate --to-global` any time to adopt global-first.',
        );
      }
    } else {
      warn(
        'local @bookedsolid/rea dep detected — global-first is recommended. ' +
          'Run `rea migrate --to-global` to strip it (this upgrade did NOT touch your deps).',
      );
    }
  }

  // Refresh this project's entry in the user-global dashboard registry
  // (`~/.rea/registry.json`) with the just-upgraded rea version. BEST-EFFORT:
  // a registry write failure must NEVER fail the upgrade — the registry lives
  // OUTSIDE the project. Idempotent (upsert keyed on the resolved root).
  try {
    await registerProject(resolvedRoot, {
      name: deriveProjectName(resolvedRoot),
      reaVersion: getPkgVersion(),
    });
  } catch (e) {
    warn(`could not update the global dashboard registry: ${e instanceof Error ? e.message : String(e)}`);
  }

  console.log('');
}

export type { Classification };
