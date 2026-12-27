/**
 * G2 (Bash-tier) — verify-gate Bash write guard (Artifact Gates, 0.54.0+).
 *
 * The editor-tier verify-gate (`src/hooks/verify-gate/`) refuses a
 * Write/Edit/MultiEdit/NotebookEdit to `.rea/tasks.jsonl` that completes a
 * task without evidence. That gate is BYPASSABLE via a raw Bash redirect:
 *
 *     echo '{"id":"t1","status":"completed"}' > .rea/tasks.jsonl
 *     python -c "..." > .rea/tasks.jsonl
 *     tee .rea/tasks.jsonl < payload
 *
 * A Bash command's RESULTING file content cannot be inspected before the
 * command runs, so this gate cannot replicate the editor gate's
 * evidence-existence check. Instead it takes the only sound enforce posture
 * for an un-inspectable write: under `g2_verify.mode` shadow/enforce it
 * REFUSES (enforce) / LOGS (shadow) any Bash command that WRITES or
 * REDIRECTS to `.rea/tasks.jsonl`, directing the agent to the sanctioned
 * `rea tasks` CLI (which enforces the evidence invariant). Under `off` the
 * command is allowed byte-identically (no scan, no audit).
 *
 * ## Write-target detection — reuse, do not hand-roll
 *
 * Target detection delegates to the AST-backed `runBlockedScan`
 * (`src/hooks/bash-scanner/`) with a single synthetic blocked entry,
 * `.rea/tasks.jsonl`. That machinery already models every shell write form
 * the blocked_paths gate models — `>`/`>>`/`&>` redirects, `tee`, `cp`/`mv`
 * destinations, `dd of=`, `install`, `sed -i`, nested `sh -c`, symlink
 * resolution, and refuse-on-uncertainty for dynamic targets — so this gate
 * inherits all of it without re-parsing redirects. A `block` verdict means
 * "this command writes to `.rea/tasks.jsonl`".
 *
 * ## Relevance (round-13 F3): mode, not keywords
 *
 * The gate keys on POLICY MODE, not command keywords. `off` (default) →
 * byte-identical no-op (no scan, no audit). shadow/enforce → the scanner runs
 * on every non-empty Bash command; a `block` verdict counts ONLY when it is a
 * STATIC match on the store (`hit_pattern === .rea/tasks.jsonl`), which the
 * scanner produces for a symlink ALIAS (`tee tasklog`) after resolving it. The
 * pre-0.13 `tasks`+`jsonl` substring pre-filter was unsound — an alias names
 * neither token — and has been removed here AND in the shim relevance gate.
 *
 * ## Out of scope (documented residuals)
 *
 *   - `python -c "open('.rea/tasks.jsonl','w')"` and other interpreter-
 *     internal writes: the walker models SHELL write targets, not what an
 *     interpreter does with its argv. The editor gate + `rea tasks` CLI
 *     remain the primary enforcement; this gate closes the shell-redirect
 *     class only.
 *   - A FULLY-DYNAMIC write target that never names the store statically
 *     (`F=$(...); echo x > "$F"`): the scanner refuses on uncertainty with a
 *     dynamic `hit_pattern`, which this gate deliberately does NOT treat as a
 *     store hit (to avoid over-refusing unrelated dynamic writes under
 *     enforce). Symlink aliases are NOT in this class — they resolve
 *     statically.
 *
 * ## Order of operations
 *
 * stdin is parsed FIRST so the payload `cwd` can feed worktree root
 * resolution (mirrors `blocked-paths-bash-gate`). HALT keys off BOTH roots
 * (repo-wide kill switch); the gate mode keys off the LOCAL (worktree)
 * root; audit lands on the COMMON (repository) root. `off` is resolved
 * before any scan so a non-opted-in repo is byte-identical to the gate not
 * existing.
 */

import type { Buffer } from 'node:buffer';
import { checkHaltRoots, formatHaltBanner } from '../_lib/halt-check.js';
import { withNestedRules, type NestedPass } from '../_lib/nested-rules.js';
import { resolveHookRoots, listSiblingWorktreeRoots } from '../../lib/worktree-roots.js';
import {
  parseHookPayload,
  MalformedPayloadError,
  TypePayloadError,
  readStdinWithTimeout,
} from '../_lib/payload.js';
import { runBlockedScan } from '../bash-scanner/index.js';
import { COMMAND_CWD_REFUSED } from '../bash-scanner/command-cwd.js';
import { loadPolicy } from '../../policy/loader.js';
import type { GateMode } from '../../policy/types.js';
import { appendAuditRecord, InvocationStatus, Tier } from '../../audit/append.js';
// Reuse the editor-gate audit tool names so BOTH G2 gates land under the
// same vocabulary — a coverage accept-list keyed on `rea.gate.g2` sees the
// Bash-tier refusal exactly like the editor-tier one; the shadow sibling
// (`rea.gate.g2.shadow`) is likewise shared.
import { G2_TOOL_NAME, G2_SHADOW_TOOL_NAME } from '../verify-gate/index.js';

const SERVER_NAME = 'rea' as const;

/**
 * The synthetic blocked entry fed to `runBlockedScan`. Project-relative,
 * lowercase — the scanner normalizes targets against the (worktree /
 * primary-checkout) root and matches case-insensitively.
 */
const TASKS_RELATIVE = '.rea/tasks.jsonl';

/**
 * A redirect operator followed by `!`, which bash and zsh read differently.
 * When the scan cannot resolve such a command, this gate refuses it too.
 */
const FORCED_REDIRECT = />&?!/;

export interface VerifyGateBashGateOptions {
  /** Internal: this pass applies a nested project's rules (nested-rules.ts). */
  nested?: NestedPass;
  reaRoot?: string;
  /**
   * `--command-cwd`: the directory the command runs in, when this gate applies
   * the policy of another project to it. Only simple writes then pass.
   */
  commandCwd?: string;
  stdinOverride?: string | Buffer;
  stderrWrite?: (s: string) => void;
}

export interface VerifyGateBashGateResult {
  exitCode: number;
  stderr: string;
  /** Resolved gate mode (test seam). */
  mode: GateMode;
  /** True when a write to `.rea/tasks.jsonl` was detected (test seam). */
  detected: boolean;
}

function refusalBanner(): string {
  return (
    `ARTIFACT GATE G2 (verification, bash-tier): direct shell write to ` +
    `.rea/tasks.jsonl refused.\n\n` +
    `A raw redirect / tee / cp / mv into the task store bypasses the evidence\n` +
    `invariant the store enforces. Use the sanctioned CLI instead:\n\n` +
    `  rea tasks add --subject "<title>"\n` +
    `  rea tasks evidence <id> --add <path>\n` +
    `  rea tasks complete <id>   # refuses a no-evidence completion\n\n` +
    `The editor-tier G2 gate enforces the same on Write/Edit; this gate closes\n` +
    `the Bash redirect path. Gate posture: policy.artifact_gates.g2_verify.mode.\n`
  );
}

function uncertainBanner(reason: string): string {
  return (
    `ARTIFACT GATE G2 (verification, bash-tier): refusing on uncertainty ` +
    `(${reason}).\n` +
    `The Bash command could not be verified free of a write to .rea/tasks.jsonl.\n` +
    `Mutate the task store via \`rea tasks\` instead.\n`
  );
}

/**
 * Pure executor. Returns `{ exitCode, stderr, mode, detected }`; the CLI
 * wrapper translates them into `process.stderr.write` + `process.exit`.
 */
export async function runVerifyGateBashGate(
  options: VerifyGateBashGateOptions = {},
): Promise<VerifyGateBashGateResult> {
  return withNestedRules(options, checkCall);
}

async function checkCall(options: VerifyGateBashGateOptions): Promise<VerifyGateBashGateResult> {
  let stderr = '';
  const writeStderr = (s: string): void => {
    stderr += s;
    if (options.stderrWrite) options.stderrWrite(s);
  };

  const stdinRaw =
    options.stdinOverride !== undefined
      ? options.stdinOverride
      : await readStdinWithTimeout(5_000);

  // Parse FIRST (for cwd). A parse error is UNCERTAIN, resolved per-mode below.
  let toolName = '';
  let cmd = '';
  let payloadCwd = '';
  let parseError = false;
  try {
    const payload = parseHookPayload(stdinRaw);
    toolName = payload.toolName;
    cmd = payload.command;
    payloadCwd = payload.cwd;
  } catch (err) {
    if (err instanceof MalformedPayloadError || err instanceof TypePayloadError) {
      parseError = true;
    } else {
      throw err;
    }
  }

  const { localRoot: reaRoot, commonRoot } = resolveHookRoots(payloadCwd, options.reaRoot);
  const auditRoot = options.nested?.auditRoot ?? commonRoot;

  // HALT — uniform across the hook tier, the kill switch always wins.
  const halt = checkHaltRoots(reaRoot, commonRoot);
  if (halt.halted) {
    writeStderr(formatHaltBanner(halt.reason));
    return { exitCode: 2, stderr, mode: 'off', detected: false };
  }

  // Resolve the gate mode. A missing/invalid policy or absent artifact_gates
  // block resolves to `off` — the gate is default-off. Mirrors the editor
  // gate's strict-loader-then-off posture so BOTH G2 gates agree on mode.
  let mode: GateMode = 'off';
  try {
    const policy = loadPolicy(reaRoot);
    mode = policy.artifact_gates?.g2_verify.mode ?? 'off';
  } catch {
    mode = 'off';
  }

  // OFF → byte-identical to the gate not existing. No scan, no audit.
  if (mode === 'off') {
    return { exitCode: 0, stderr, mode, detected: false };
  }

  const audit = async (
    toolNameForRecord: string,
    status: InvocationStatus,
    metadata: Record<string, unknown>,
  ): Promise<void> => {
    try {
      await appendAuditRecord(auditRoot, {
        tool_name: toolNameForRecord,
        server_name: SERVER_NAME,
        tier: Tier.Write,
        status,
        metadata,
      });
    } catch {
      /* best-effort — an audit-write failure must not change the verdict */
    }
  };

  const resolveHit = async (
    metadata: Record<string, unknown>,
    banner: string,
  ): Promise<VerifyGateBashGateResult> => {
    if (mode === 'shadow') {
      await audit(G2_SHADOW_TOOL_NAME, InvocationStatus.Allowed, { ...metadata, source: 'bash' });
      return { exitCode: 0, stderr, mode, detected: true };
    }
    // enforce
    await audit(G2_TOOL_NAME, InvocationStatus.Denied, { ...metadata, source: 'bash' });
    writeStderr(banner);
    return { exitCode: 2, stderr, mode, detected: true };
  };

  // UNCERTAIN: malformed payload. UNCERTAIN ≡ REFUSE at enforce; log at shadow.
  if (parseError) {
    return resolveHit(
      { would_block: true, reason: 'malformed_payload' },
      uncertainBanner('malformed payload'),
    );
  }

  // Non-Bash tool calls bypass (Claude Code already filters, defence-in-depth).
  if (toolName !== '' && toolName !== 'Bash') {
    return { exitCode: 0, stderr, mode, detected: false };
  }

  // Empty command → allow.
  if (cmd.length === 0) {
    return { exitCode: 0, stderr, mode, detected: false };
  }

  // Round-13 F3: NO keyword pre-filter. The previous `tasks`+`jsonl` substring
  // relevance was UNSOUND for symlink aliases (`tee tasklog` names neither),
  // so it short-circuited before the scanner could resolve the alias. Mode
  // already gated `off` above (byte-identical, no scan); when opted-in we scan
  // EVERY non-empty Bash command and let the AST scanner's write-target
  // detection — which canonicalizes/follows symlinks — decide.
  const siblingRoots = listSiblingWorktreeRoots(commonRoot, reaRoot);
  const verdict = runBlockedScan(
    {
      reaRoot,
      ...(options.commandCwd !== undefined ? { commandCwd: options.commandCwd } : {}),
      commonRoot,
      siblingRoots,
      // Round-57 P1: a Bash command run from a SUBDIRECTORY resolves a relative
      // redirect against its OWN cwd, not the repo root. Thread the payload cwd
      // so `> ../.rea/tasks.jsonl` from a subdir is resolved against that cwd
      // (reaching the store) instead of joining repo-root-relative and landing
      // outside the root — where the store-write would slip the scan. reaRoot
      // stays a resolution base, so repo-root-relative + absolute writes are
      // still caught unchanged.
      cwd: options.nested?.cwd ?? payloadCwd,
      nested: options.nested !== undefined,
      blockedPaths: [TASKS_RELATIVE],
      // A cross-root target (worktree → primary/sibling) is still the task
      // store of THAT stream — union with the same synthetic entry.
      blockedPathsForRoot: () => [TASKS_RELATIVE],
    },
    cmd,
  );

  // Another project's rules are being applied and the command is not simple
  // enough to know what it writes.
  if (verdict.hit_pattern === COMMAND_CWD_REFUSED) {
    return resolveHit(
      { would_block: true, reason: 'command_cwd_not_simple' },
      `${verdict.reason ?? ''}\n${uncertainBanner('not a simple write')}`,
    );
  }

  if (
    verdict.verdict === 'block' &&
    verdict.hit_pattern !== TASKS_RELATIVE &&
    FORCED_REDIRECT.test(cmd)
  ) {
    return resolveHit(
      { would_block: true, reason: 'redirect_unresolved' },
      uncertainBanner('unresolved redirect'),
    );
  }

  // A `block` verdict is a G2 hit ONLY when it is a STATIC match on the task
  // store (`hit_pattern === TASKS_RELATIVE`) — which INCLUDES a symlink ALIAS
  // the scanner resolved (`tee tasklog` → `.rea/tasks.jsonl`). A dynamic /
  // refuse-on-uncertainty block (unresolvable `> "$VAR"`) is NOT necessarily
  // the store; a default-off defence-in-depth gate must not over-refuse
  // unrelated dynamic writes. Fully-dynamic store writes that never name it
  // statically remain a documented residual (see the module header).
  if (verdict.verdict !== 'block' || verdict.hit_pattern !== TASKS_RELATIVE) {
    return { exitCode: 0, stderr, mode, detected: false };
  }

  return resolveHit(
    {
      would_block: true,
      reason: 'bash_write_to_tasks',
      ...(verdict.detected_form !== undefined ? { detected_form: verdict.detected_form } : {}),
      command_preview: cmd.slice(0, 256),
    },
    refusalBanner(),
  );
}

/**
 * CLI entry point — `rea hook verify-gate-bash-gate`.
 */
export async function runHookVerifyGateBashGate(
  options: VerifyGateBashGateOptions = {},
): Promise<void> {
  const result = await runVerifyGateBashGate({
    ...options,
    stderrWrite: (s) => process.stderr.write(s),
  });
  process.exit(result.exitCode);
}
