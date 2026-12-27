/**
 * Pre-push hook installer (0.11.0 stateless push-gate).
 *
 * The 0.11.0 push-gate is a single 15-line shell stub that delegates to
 * `rea hook push-gate` — no structural parsing of a bash body, no audit-log
 * grep, no cache lookup. This module writes that stub into the right
 * location and refuses to stomp foreign hooks.
 *
 * ## Install policy (decision tree)
 *
 * 1. `core.hooksPath` unset (vanilla git):
 *    → Install `.git/hooks/pre-push` (via `git rev-parse --git-path`). The
 *      `.husky/pre-push` file is shipped by `rea init` as a source-of-truth
 *      copy but is not consulted by git unless `core.hooksPath=.husky` is
 *      set.
 *
 * 2. `core.hooksPath=.husky` (typical Husky 9 install):
 *    → Do NOT install the `.git/hooks/pre-push` fallback. `.husky/pre-push`
 *      is already rea's canonical gate and lives under the canonical copy
 *      module (see `src/cli/install/copy.ts`). `rea upgrade` refreshes it
 *      there.
 *
 * 3. `core.hooksPath` set to anything else, and a foreign pre-push lives
 *    under it:
 *    → Leave it alone, warn the operator, let `rea doctor` flag the gap.
 *
 * 4. `core.hooksPath` set but the target directory has no pre-push:
 *    → Install the stub there — that's where git will look.
 *
 * Idempotency: every install writes a stable marker header. Re-running
 * `rea init` / `rea upgrade` refreshes files carrying the marker and
 * NEVER overwrites a hook without one. The marker comparison is
 * anchored at byte 0 (exact line after the shebang), not a substring
 * match — otherwise a comment or log output that happens to contain
 * the marker text could cause a foreign hook to be reclassified as
 * rea-managed and silently stomped.
 *
 * ## Stub body
 *
 * The body is 15 lines of POSIX sh:
 *
 *   - If `.rea/HALT` exists, print the reason and exit 1.
 *   - Otherwise `exec rea hook push-gate`, which runs `codex exec review`
 *     against the diff and exits 0/1/2 accordingly.
 *
 * All real work lives in `src/hooks/push-gate/index.ts`. Keeping the
 * shell body minimal means the only things that could regress are HALT
 * detection and the exec path — both trivially testable.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import properLockfile from 'proper-lockfile';
import { warn } from '../utils.js';
import { describeMissingGitRepo } from './git-repo.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

/**
 * Marker baked into every rea-installed fallback pre-push hook. Anchored on
 * the second line of the file (immediately after the shebang) for
 * classification. Bump the version suffix whenever the body semantics
 * change so upgrades can migrate old installs cleanly.
 *
 * v7 — round-50/51/54/55 mode-aware fail-closed body: the preflight
 *      old-CLI compat path is no longer a blanket fail-OPEN. When the
 *      resolved rea lacks `preflight`, `_rea_review_gate_mode` resolves the
 *      EFFECTIVE review-gate mode (g3_review authoritative over legacy
 *      local_review, mirroring resolveEffectiveReviewMode) and the tri-state
 *      contract applies: enforce → fail CLOSED (exit 2 + CONFIG-ERROR),
 *      shadow → WARN + allow, off/absent → allow. The body semantics changed,
 *      so the marker bumps to force `rea init` to rewrite stale v6 installs.
 * v6 — 0.54.0 worktree-aware body: the CLI resolves via a REA_CLI_ROOT
 *      fallback (worktree without its own install → primary checkout,
 *      cross-repo verified) and preflight runs `--operation push`. The
 *      body semantics changed, so the marker bumps to force `rea
 *      upgrade` to rewrite v5 installs.
 * v5 — 0.26.0 local-first enforcement: body runs `rea preflight --strict --operation push`
 *      BEFORE the push-gate dispatch. `rea preflight` refuses the push
 *      when no recent `rea.local_review` audit entry covers HEAD; the
 *      legacy push-gate then runs as the second layer (codex on push).
 *      Honors `policy.review.local_review.mode: off` and
 *      `REA_SKIP_LOCAL_REVIEW=<reason>` for opt-out / per-push override.
 * v4 — 0.13.0 extension-hook chaining: rea body sources `.husky/pre-push.d/*`
 *      fragments after its own work and before the final `exec`, in lex
 *      order. Non-zero fragment exit fails the hook.
 * v3 — 0.12.0 BODY_TEMPLATE rewrite: positional-args dispatch via `case`
 *      arms with `set --`, removing the `exec $REA_BIN` word-splitting bug
 *      that broke pushes from repo paths containing spaces.
 * v2 — 0.11.0 stateless push-gate body (no bash core, no audit grep).
 * v1 — 0.10.x and prior, delegated to `.claude/hooks/push-review-gate.sh`.
 */
export const FALLBACK_MARKER = '# rea:pre-push-fallback v7';

/** Legacy v6 marker (0.54.x – pre-mode-aware bodies). Refresh-on-upgrade. */
export const LEGACY_FALLBACK_MARKER_V6 = '# rea:pre-push-fallback v6';

/** Legacy v5 marker (0.26.x – 0.53.x bodies). Refresh-on-upgrade. */
export const LEGACY_FALLBACK_MARKER_V5 = '# rea:pre-push-fallback v5';

/** Legacy v4 marker (0.13.x – 0.25.x bodies). Refresh-on-upgrade. */
export const LEGACY_FALLBACK_MARKER_V4 = '# rea:pre-push-fallback v4';

/** Legacy v3 marker (0.12.x bodies). Refresh-on-upgrade. */
export const LEGACY_FALLBACK_MARKER_V3 = '# rea:pre-push-fallback v3';

// Legacy v4 marker is declared above next to the v5 (current) marker so
// the canonical/current pair sits together. Keep this comment as an
// anchor — `LEGACY_FALLBACK_MARKER_V4` is exported above.

/** Legacy v2 marker (0.11.x bodies). Refresh-on-upgrade. */
export const LEGACY_FALLBACK_MARKER_V2 = '# rea:pre-push-fallback v2';

/** Legacy v1 marker — used by upgrade migration to detect old installs. */
export const LEGACY_FALLBACK_MARKER_V1 = '# rea:pre-push-fallback v1';

/**
 * Marker present in the shipped `.husky/pre-push` governance gate. The
 * second line of the shipped husky hook is this marker — rea upgrade
 * detects it to refresh in-place. Bump the suffix whenever the body
 * changes; pre-0.13 markers live in `LEGACY_HUSKY_GATE_MARKER_V{1,2,3}`.
 */
export const HUSKY_GATE_MARKER = '# rea:husky-pre-push-gate v6';

/** Legacy v5 husky-gate marker (0.26.x – 0.53.x). Refresh-on-upgrade. */
export const LEGACY_HUSKY_GATE_MARKER_V5 = '# rea:husky-pre-push-gate v5';

/** Legacy v4 husky marker (0.13.x – 0.25.x bodies). Refresh-on-upgrade. */
export const LEGACY_HUSKY_GATE_MARKER_V4 = '# rea:husky-pre-push-gate v4';

/** Legacy v3 husky marker (0.12.x bodies). Refresh-on-upgrade. */
export const LEGACY_HUSKY_GATE_MARKER_V3 = '# rea:husky-pre-push-gate v3';

/** Legacy v2 husky marker (0.11.x bodies). Refresh-on-upgrade. */
export const LEGACY_HUSKY_GATE_MARKER_V2 = '# rea:husky-pre-push-gate v2';

/** Legacy v1 husky marker for migration. */
export const LEGACY_HUSKY_GATE_MARKER_V1 = '# rea:husky-pre-push-gate v1';

/**
 * Body-level marker so a hook that carries the header marker but has an
 * empty body (stubbed out by a consumer) is NOT classified as rea-managed.
 * A real rea hook always carries both markers.
 */
export const HUSKY_GATE_BODY_MARKER = '# rea:gate-body-v6';

/** Legacy v5 gate-body marker (0.26.x – 0.53.x). Refresh-on-upgrade. */
export const LEGACY_HUSKY_GATE_BODY_MARKER_V5 = '# rea:gate-body-v5';

/** Legacy v4 body marker (0.13.x – 0.25.x bodies). Refresh-on-upgrade. */
export const LEGACY_HUSKY_GATE_BODY_MARKER_V4 = '# rea:gate-body-v4';

/** Legacy v3 body marker (0.12.x bodies). Refresh-on-upgrade. */
export const LEGACY_HUSKY_GATE_BODY_MARKER_V3 = '# rea:gate-body-v3';

/** Legacy v2 body marker (0.11.x bodies). Refresh-on-upgrade. */
export const LEGACY_HUSKY_GATE_BODY_MARKER_V2 = '# rea:gate-body-v2';

/** Legacy body marker — used by upgrade migration detection. */
export const LEGACY_HUSKY_GATE_BODY_MARKER_V1 = '# rea:gate-body-v1';

// ---------------------------------------------------------------------------
// Body templates
// ---------------------------------------------------------------------------

/**
 * The canonical 0.11.0 stub body, used for BOTH `.git/hooks/pre-push`
 * fallback AND `.husky/pre-push` (same code, same markers — the only
 * difference is the header marker on line 2 which identifies the install
 * shape for upgrade classification).
 *
 * Hand-maintained POSIX sh. Keep under 20 lines. Every statement must be
 * meaningful — ballast breaks the "shell body does only HALT + exec" story
 * that makes the gate trivially auditable.
 */
const BODY_TEMPLATE = `set -eu

# REA push-gate (0.11.0+). The heavy lifting — git diff resolution, Codex
# invocation, verdict inference, audit write — lives in
# \`src/hooks/push-gate/\` and is invoked via \`rea hook push-gate\`.
# This stub only short-circuits on the kill-switch and resolves the rea
# binary (in priority: project node_modules/.bin/rea → dogfood dist →
# PATH → npx).
#
# The 0.10.x hooks assumed rea was on PATH. Consumers who bootstrap via
# \`npx @bookedsolid/rea init\` have no persistent global rea install, so
# the bare \`exec rea\` pattern fails with "rea: not found" on push. We
# resolve against the project-local node_modules/.bin first, then PATH,
# then fall back to npx so the gate runs in every documented setup.

REA_ROOT=\$(git rev-parse --show-toplevel 2>/dev/null || pwd)

# 0.54.0 round-35 P1: a linked worktree frequently has no local install
# (node_modules/dist live only in the PRIMARY checkout). Resolve the
# CLI from ONE seam: the worktree first, then the primary checkout
# (.git-file discriminator), then the PATH/npx tiers below unchanged.
# REA_ROOT itself stays the worktree — HALT and policy are resolved
# against it; only CLI dispatch follows REA_CLI_ROOT.
REA_CLI_ROOT="\$REA_ROOT"
if [ ! -x "\${REA_ROOT}/node_modules/.bin/rea" ] && [ ! -f "\${REA_ROOT}/dist/cli/index.js" ] \\
   && [ -f "\${REA_ROOT}/.git" ]; then
  _rea_common_dir=\$(git -C "\$REA_ROOT" rev-parse --git-common-dir 2>/dev/null || true)
  case "\$_rea_common_dir" in
    "") : ;;
    /*) : ;;
    *) _rea_common_dir="\${REA_ROOT}/\${_rea_common_dir}" ;;
  esac
  if [ -n "\$_rea_common_dir" ]; then
    _rea_common=\$(dirname "\$_rea_common_dir")
    # Round-3 P2: verify the dirname candidate is the SAME repository
    # (its git-common-dir resolves to ours) — a bare/separate-git-dir
    # layout nesting metadata under an UNRELATED checkout must not have
    # its CLI executed against this repo's push.
    _rea_same_repo=0
    if [ -d "\${_rea_common}/.rea" ] || [ -e "\${_rea_common}/.git" ]; then
      _cc=\$(git -C "\$_rea_common" rev-parse --git-common-dir 2>/dev/null || true)
      case "\$_cc" in "") : ;; /*) : ;; *) _cc="\${_rea_common}/\${_cc}" ;; esac
      if [ -n "\$_cc" ]; then
        _x=\$(cd "\$_cc" 2>/dev/null && pwd -P) || _x="\$_cc"
        _y=\$(cd "\$_rea_common_dir" 2>/dev/null && pwd -P) || _y="\$_rea_common_dir"
        [ "\$_x" = "\$_y" ] && _rea_same_repo=1
      fi
    fi
    # Round-36 P2: a foreign nested checkout (verification failed) OR a
    # --separate-git-dir primary whose metadata is external — fall back
    # to git's first listed worktree (THIS repo's main one).
    if [ "\$_rea_same_repo" = "0" ]; then
      _rea_common=\$(git -C "\$REA_ROOT" worktree list --porcelain 2>/dev/null \\
        | sed -n 's/^worktree //p' | head -n 1)
    fi
    if [ -n "\$_rea_common" ] && [ "\$_rea_common" != "\$REA_ROOT" ] \\
       && { [ -d "\${_rea_common}/.rea" ] || [ -e "\${_rea_common}/.git" ]; } \\
       && { [ -x "\${_rea_common}/node_modules/.bin/rea" ] \\
            || { [ -f "\${_rea_common}/dist/cli/index.js" ] && [ -f "\${_rea_common}/package.json" ] \\
                 && grep -q '"name": *"@bookedsolid/rea"' "\${_rea_common}/package.json" 2>/dev/null; }; }; then
      REA_CLI_ROOT="\$_rea_common"
    fi
  fi
fi
# HALT freeze contract (round-33 P1). A frozen repo (\`.rea/HALT\` present) must
# refuse the push with ZERO CLI dependency — the freeze has to hold even when
# the CLI ladder below falls back to an older/global rea or hits the
# no-preflight compat path (round-32 F1). Mirrors the pre-commit HALT probe
# (round-18 F2 / round-19 F1) and \`hooks/_lib/halt-check.sh\`, which this
# standalone git hook cannot source: probe the LOCAL worktree root AND the
# COMMON (primary-checkout) root, so a sibling-worktree push cannot bypass a
# repo-wide freeze. The \`.git\`-is-a-FILE test is the cheap gate for "is this
# even a linked worktree" (plain checkouts pay only the -f test, zero git
# subprocesses). The common root is \`git worktree list --porcelain\`'s FIRST
# \`worktree \` line (the main working tree) — robust under \`--separate-git-dir\`
# / absorbed-submodule gitfiles where dirname(git-common-dir) is EXTERNAL
# metadata, and it never false-freezes on a foreign repo's HALT (git lists only
# THIS repo's worktrees). Every git call is \`|| true\`-guarded → a broken/absent
# git degrades to a LOCAL-only probe. ABSENCE at both roots = fall through to
# the CLI/preflight ladder; this check never hard-fails a push on its own.
# bash-3.2/BSD-safe.
_rea_halt_common="\$REA_ROOT"
if [ -f "\${REA_ROOT}/.git" ]; then
  _rea_main=\$(git -C "\$REA_ROOT" worktree list --porcelain 2>/dev/null \\
    | sed -n 's/^worktree //p' | head -n 1 || true)
  if [ -n "\$_rea_main" ] && [ "\$_rea_main" != "\$REA_ROOT" ] \\
     && { [ -d "\${_rea_main}/.rea" ] || [ -e "\${_rea_main}/.git" ]; }; then
    _rea_halt_common="\$_rea_main"
  fi
fi
for _rea_hf in "\${REA_ROOT}/.rea/HALT" "\${_rea_halt_common}/.rea/HALT"; do
  if [ -f "\$_rea_hf" ]; then
    printf 'REA HALT: %s\\nAll push operations suspended. Run: rea unfreeze\\n' \\
      "\$(head -c 1024 "\$_rea_hf" 2>/dev/null || echo 'Reason unknown')" >&2
    exit 2
  fi
  [ "\$REA_ROOT" = "\$_rea_halt_common" ] && break
done

# Dispatch the rea CLI as a positional-args list rather than a string
# (the 0.11.x \`exec \$REA_BIN ...\` pattern broke when REA_ROOT contained
# whitespace because the unquoted \$REA_BIN expansion underwent word
# splitting; \`/Users/jane/My Projects/repo\` produced four argv tokens
# instead of two). The \`set --\` form below preserves spaces verbatim.
#
# 0.13.2 fix: the dispatch + invocation runs inside a SUBSHELL so the
# \`set --\` rewrite does NOT bleed into the parent's \$@. Before 0.13.2,
# the parent's \$@ ended up as the rea-CLI argv (\`node /path/dist/cli/index.js
# hook push-gate <remote-name> <remote-url>\`) and the extension-fragment
# loop below passed that mangled argv to fragments instead of git's
# original \`<remote-name> <remote-url>\`. The subshell scopes the rewrite
# so fragments see git's argv unchanged.
#
# The pre-push stdin carries one line per refspec; the subshell inherits
# stdin unchanged. \$@ on entry carries git's <remote-name> <remote-url>;
# the subshell sees those as its initial \$@, appends them inside each
# \`set --\` arm, and the parent's \$@ is preserved.

# 0.26.0 local-first enforcement (CTO directive 2026-05-05). Run
# \`rea preflight --strict --operation push\` BEFORE the push-gate dispatch. Preflight
# refuses (exit 2) when no recent \`rea.local_review\` audit entry
# covers HEAD, when commit-hygiene thresholds are exceeded, or when
# the kill-switch is active. The legacy push-gate then runs as the
# SECOND layer (codex on the diff). Honors:
#   - policy.review.local_review.mode: off  → preflight is no-op
#   - REA_SKIP_LOCAL_REVIEW="<reason>"      → bypass + audit
# We resolve the rea binary the same way the dispatch below does.
#
# 0.26.0 preflight COMPAT (round-32 F1 / round-50 P1). The \`--operation\` flag
# is NEW in this release. A RESOLVED but OLDER rea CLI — a repo pinned below
# this release, or a stale PATH/global fallback — does not know it, and
# commander exits \`unknown option '--operation'\`, which would HARD-BLOCK every
# push before the gate runs. \`_rea_preflight\` tries the current invocation; on
# an unknown-option/unknown-command error it RETRIES the pre-0.26
# \`preflight --strict\` form so the gate STILL RUNS on the older CLI.
#
# When even the retry is \`unknown command\` (a CLI too old to have \`preflight\`
# at ALL), the disposition is MODE-AWARE (round-50 P1 — off means off):
#   - review gate ACTIVE (review.local_review.mode OR artifact_gates.g3_review.mode
#     is shadow/enforce) → FAIL CLOSED (exit 2 + CONFIG-ERROR). Silently
#     disabling a configured git-side review gate because the resolved rea is
#     old is a security fail-open.
#   - review gate OFF, or no policy file → FAIL OPEN (rc 0) — an off-gate repo must
#     not be blocked just because the resolved rea is old.
# An \`unknown option\` at the retry stage (a pure flag mismatch on an otherwise
# preflight-capable CLI) ALWAYS fails open — it must never block a push. A
# GENUINE refusal (exit 2, no unknown-* marker) propagates unchanged. \$@ is
# the resolved CLI prefix.
#
# _rea_review_gate_mode: ECHOES the EFFECTIVE review-gate mode from THIS repo's
# LOCAL policy at \${REA_ROOT}/.rea/policy.yaml — \`enforce\`, \`shadow\`, or \`off\`.
# Mirrors the canonical resolveEffectiveReviewMode (src/cli/preflight.ts) by
# PRESENCE + PRECEDENCE, NOT strongest-wins (round-55 P1):
#   1. artifact_gates.g3_review.mode PRESENT (any value) → that value wins, even
#      when legacy says enforce (garbage/unrecognized g3 value → \`enforce\`).
#   2. else review.local_review.mode PRESENT → legacy vocab \`off\`/\`enforced\`:
#      \`off\` → off, ANY other value → \`enforce\`.
#   3. else BOTH keys ABSENT → the CLI's own default: \`off\` with an artifact_gates
#      block, whose g3_review defaults to off, and otherwise \`enforce\`. An old CLI
#      must not switch off the review of a repo that has a policy.
# REA_ROOT is the local worktree root resolved above; policy is per-worktree, so
# the LOCAL policy governs. Dependency-free (awk only), BSD/GNU/bash-3.2 safe,
# single pass. Detection recognizes each key's mode in (a) block form — the key
# on its own line with a \`mode:\` value on an indented line inside its block
# (indentation-disarmed so a sibling block's \`mode:\` cannot false-trip); OR (b)
# inline flow map on a SINGLE logical line at ANY nesting depth
# (\`g3_review: { mode: off }\`, \`artifact_gates: { g3_review: { mode: off } }\`).
# Value matching strips non-alpha so \`off\`, \`"off"\`, \`enforced # note\` all match.
# Wrapper dispositions: policy ABSENT → \`off\` (ALLOW); awk unavailable → \`enforce\`
# (cannot parse a governed policy → bias fail-CLOSED).
_rea_review_gate_mode() {
  _rea_pol="\${REA_ROOT}/.rea/policy.yaml"
  [ -f "\$_rea_pol" ] || { printf 'off'; return 0; }
  command -v awk >/dev/null 2>&1 || { printf 'enforce'; return 0; }
  _rea_m=\$(awk '
    # Attributes each mode to the map that DIRECTLY holds it, so one gate can
    # never read a sibling, nested, commented or quoted mode. Flow maps go
    # through a character scanner (scan) whose state carries across lines:
    # d=depth, name[d]=current key, own[d]=key owning the map, st=0 reading a
    # key, 1 its value, 2 after it; sq[d]=1 in a sequence, whose items belong to
    # the key (sn[d]) that holds it. Block maps are tracked by indentation:
    # blk=wanted key, bi/ci=its and its children indent. A value may start on a
    # later line: pend=key still waiting for one, mp=gate whose mode is.
    function ind(str,   n){ n=0; while (substr(str,n+1,1)==" ") n++; return n }
    function trim(str){ sub(/^[ \\t]+/,"",str); sub(/[ \\t]+\$/,"",str); return str }
    function props(str){ while (str ~ /^[&!]/) { if (!sub(/^[^ \\t]*[ \\t]+/,"",str)) return ""; } return str }
    function keyname(str){ str=trim(str); sub(/^\\?([ \\t]+|\$)/,"",str); return trim(props(str " ")) }
    function bare(str,   b){ b=substr(str,1,1); return (b==DQ || b==SQ) ? substr(str,2,length(str)-2) : str }
    # An alias (*name) is not resolved. As a mode it counts as enforce. So does
    # one that can supply gate k while its mode is not spelled out: as the value
    # of k or artifact_gates, or merged (<<) into k, artifact_gates or the root.
    # inag/agi=inside artifact_gates and its indent, sib=indent of its gates,
    # mine=the current one is k, was=the value of such a key is still to come.
    function mayhold(line,k,   a,i,m,w,hit,scope){
      a=line; sub(/^[ \\t]*/,"",a); if (a=="" || a ~ /^#/) return 0
      if (d>0 && q!="") { if (!(i=index(a,q))) return 0; a=substr(a,i+1) }
      # Unquote single words, which can be keys. Drop every other quoted text.
      while (match(a,"[" DQ SQ "][A-Za-z0-9_-]+[" DQ SQ "]")) a=substr(a,1,RSTART-1) substr(a,RSTART+1,RLENGTH-2) substr(a,RSTART+RLENGTH)
      gsub(DQ "[^" DQ "]*" DQ,"",a); gsub(SQ "[^" SQ "]*" SQ,"",a)
      if (match(a,"(^|[:,{[][ \\t]*)[" DQ SQ "]")) a=substr(a,1,RSTART+RLENGTH-2)
      sub(/[ \\t]#.*\$/,"",a); sub(/[ \\t]+\$/,"",a); i=ind(line)-top
      while (sub(/:[ \\t]+[&!][^ \\t]*[ \\t]+/,": ",a)) i=i  # anchors and tags
      w="(^|[^A-Za-z0-9_-])"; m="[ \\t]*:[ \\t]*[[]?[ \\t]*[*][A-Za-z0-9_]"
      hit=(was && a ~ /^[*][A-Za-z0-9_]/)
      if (inag && i<=agi && a !~ /^[]}]/) inag=0
      if (a ~ (w "(artifact_gates|" k ")" m)) hit=1
      if (a ~ (w "(artifact_gates|" k ")[ \\t]*:[ \\t]*[{][^{}]*<<" m) || a ~ ("^[{][^{}]*<<" m)) hit=1
      if (a ~ (w "artifact_gates[ \\t]*:")) { inag=1; agi=i; sib=-1; mine=0 }
      else if (inag && (sib<0 || i<=sib)) { sib=i; mine=(a ~ ("^" k "[ \\t]*:")); if (agi==0) ag=1 }
      scope=(i==0 || (d==1 && name[0]=="") || (inag && (i<=sib || mine)))
      gsub(/[{][^{}]*[}]/,"",a)
      if (scope && a ~ (w "<<" m)) hit=1
      was=(a ~ (w "(artifact_gates|" k ")[ \\t]*:\$") || (scope && a ~ (w "<<[ \\t]*:\$")))
      return hit
    }
    # The quote that str opens and does not close, else "". ends: does str close it?
    function opens(str,   c){ c=substr(str,1,1); return ((c==DQ || c==SQ) && !ends(substr(str,2),c)) ? c : "" }
    function ends(str,c){ if (c==DQ) gsub(/\\\\./,"",str); else gsub(SQ SQ,"",str); return index(str,c)>0 }
    function classify(v){
      v=props(trim(v)); if (v ~ /^[*]/) return "enforce"
      gsub(/[^A-Za-z]/,"",v)
      if (v ~ /^enforce/) return "enforce"
      if (v ~ /^shadow/) return "shadow"
      if (v ~ /^off/) return "off"
      return ""
    }
    function wanted(k){ return k=="g3_review" || k=="local_review" }
    function named(str){ return index(str,"g3_review")>0 || index(str,"local_review")>0 }
    function found(k,m){ if (k=="g3_review") { g3p=1; g3v=m } else { lgp=1; lgv=m } }
    function endval(){ if (st==1 && name[d]=="mode" && wanted(own[d])) found(own[d], classify(tok)); tok="" }
    function scan(str,   i,n,c){
      n=length(str)
      for (i=1; i<=n; i++) {
        c=substr(str,i,1)
        if (q!="") {
          if (q==DQ && c==BS) i++
          else if (c!=q) tok=tok c
          else if (q==SQ && substr(str,i+1,1)==SQ) i++
          else q=""
        }
        else if ((c==DQ || c==SQ) && keyname(tok)=="") { q=c; tok="" }
        else if (c=="#" && (i==1 || substr(str,i-1,1) ~ /[ \\t]/)) break
        else if (c=="{" || c=="[") {
          d++; sq[d]=(c=="["); tok=""
          if (c=="{" && d==2 && name[0]=="" && name[1]=="artifact_gates") ag=1
          own[d]=(st!=1 ? "" : sq[d] ? own[d-1] : name[d-1])
          name[d]=(st==1 && sq[d] ? name[d-1] : ""); sn[d]=name[d]; st=(sq[d] ? 1 : 0)
        }
        else if (c==":" && (st==0 || (sq[d] && st==1)) && tok !~ /(^|[ \\t])[&!][^ \\t]*\$/) { name[d]=keyname(tok); tok=""; st=1 }
        else if (c==",") { endval(); name[d]=sn[d]; st=(sq[d] ? 1 : 0) }
        else if (c=="}" || c=="]") { endval(); d--; st=2; if (d==0) return }
        else tok=tok c
      }
      tok=tok " "
    }
    function open(key0,str){ d=0; own[0]=blk; name[0]=key0; st=1; tok=""; q=""; scan(str) }
    BEGIN { DQ=sprintf("%c",34); SQ=sprintf("%c",39); BS=sprintf("%c",92); d=0; q=""; blk=""; pend=""; mp=""; text=-1; top=-1; oq=""; seen=0; g3p=0; g3v=""; lgp=0; lgv="" }
    {
      sub(/\\r\$/,"")
      gsub(/!<[^>]*>/,"!t")
      if (oq!="") { if (ends(\$0,oq)) oq=""; next }  # inside a quoted scalar
      if (top<0 && \$0 !~ /^[ \\t]*(#|\$)/ && \$0 !~ /^(---|%)/) top=ind(\$0)  # indent of the root map
      if ((text<0 || ind(\$0)<=text) && mayhold(\$0,"g3_review")) al=1
      s=\$0; sub(/^[ \\t]*/,"",s)
      if (d>0) { if (substr(s,1,1)!="#" && named(s)) seen=1; scan(\$0); next }
      if (s=="" || substr(s,1,1)=="#") next
      i=ind(\$0)
      if (text>=0) {
        if (i>text) { if (mp!="") found(mp, classify(s)); mp=""; next }
        text=-1
      }
      sub(/^---[ \\t]+/,"",s)
      while (s ~ /^-[ \\t]/) { i++; s=substr(s,2); while (s ~ /^[ \\t]/) { i++; s=substr(s,2) } }
      if (blk!="" && i<=bi) blk=""
      if (s ~ /^\\?[ \\t]/) { sub(/[ \\t]#.*\$/,"",s); pend=bare(keyname(s)); mp=""; next }
      s=props(s); if (s=="" || substr(s,1,1)=="#") next
      c=substr(s,1,1)
      if (c=="{" || c=="[") { if (named(s) || wanted(pend) || blk!="") seen=1; open(pend,s); pend=""; next }
      has=0
      if (c==DQ || c==SQ) {
        p=index(substr(s,2),c)
        if (p) { k=substr(s,2,p-1); r=trim(substr(s,p+2)); has=(substr(r,1,1)==":"); r=substr(r,2) }
      } else {
        p=index(s,":")
        if (p) { k=trim(substr(s,1,p-1)); r=substr(s,p+1); has=1 }
      }
      if (!has) { oq=opens(s); if (mp!="") found(mp, classify(s)); mp=""; next }
      if (k=="") k=pend
      pend=""; mp=""
      r=props(trim(r)); c=substr(r,1,1)
      if (c=="{" && k=="artifact_gates" && i==top) ag=1
      if (c=="{" || c=="[") { if (named(s) || wanted(k) || blk!="") seen=1; open(k,r); next }
      oq=opens(r); sub(/^#.*/,"",r); sub(/[ \\t]#.*\$/,"",r)
      if (r ~ /^[|>][-+0-9]*[ \\t]*\$/) text=i
      if (r=="") pend=k
      if (blk!="") {
        if (ci<0 || i<ci) ci=i
        if (i==ci && k=="mode") found(blk, classify(r))
        if (i==ci && k=="mode" && (r=="" || text>=0)) mp=blk
      }
      if (wanted(k)) { blk=k; bi=i; ci=-1 }
    }
    # An unterminated flow map is an unparseable policy: if it names a review
    # gate, bias fail-closed.
    END {
      if (d>0 && seen) print "enforce"
      else if (g3p) print (g3v=="" ? "enforce" : g3v)
      else print ((lgv=="off" || (!lgp && ag && d==0)) && !al ? "off" : "enforce")
    }
  ' "\$_rea_pol" 2>/dev/null) || { printf 'enforce'; return 0; }
  case "\$_rea_m" in
    enforce) printf 'enforce' ;;
    shadow) printf 'shadow' ;;
    *) printf 'off' ;;
  esac
}
_rea_preflight() {
  _pf_out=\$("\$@" preflight --strict --operation push 2>&1) && _pf_rc=0 || _pf_rc=\$?
  if [ "\$_pf_rc" -ne 0 ]; then
    case "\$_pf_out" in
      *"unknown option"* | *"unknown command"*)
        _pf_out=\$("\$@" preflight --strict 2>&1) && _pf_rc=0 || _pf_rc=\$?
        case "\$_pf_out" in
          *"unknown command"*)
            # CLI lacks \`preflight\` entirely. Round-54 tri-state:
            #   enforce → FAIL CLOSED (config error); shadow → WARN + ALLOW
            #   (observe-only never blocks); off/absent → ALLOW silently.
            case "\$(_rea_review_gate_mode)" in
              enforce)
                printf 'rea: CONFIG-ERROR — pre-push blocked (fail-closed).\\n' >&2
                printf '  The resolved rea CLI has no \`preflight\` command, but this repo has an\\n' >&2
                printf '  ENFORCE review gate (review.local_review.mode or artifact_gates.g3_review.mode\\n' >&2
                printf '  = enforce, the default). Refusing to push without a coverage check. Fix one:\\n' >&2
                printf '    - upgrade rea (e.g. \`npm i -g @bookedsolid/rea\`), or\\n' >&2
                printf '    - set the gate mode to \`off\` in .rea/policy.yaml, or\\n' >&2
                printf '    - bypass this one push with REA_SKIP_LOCAL_REVIEW="<reason>".\\n' >&2
                _pf_out=""; _pf_rc=2 ;;
              shadow)
                printf 'rea: WARN — review gate (shadow) could not run: resolved rea CLI has no \`preflight\` command; not blocking.\\n' >&2
                _pf_out=""; _pf_rc=0 ;;
              *)
                _pf_out=""; _pf_rc=0 ;;
            esac
            ;;
          *"unknown option"*)
            # Pure flag incompatibility on a preflight-capable CLI — never block
            # (any mode). A flag mismatch is not a "gate could not run" signal.
            _pf_out=""; _pf_rc=0 ;;
        esac
        ;;
    esac
  fi
  if [ -n "\$_pf_out" ]; then printf '%s\\n' "\$_pf_out" >&2; fi
  return "\$_pf_rc"
}
if (
  if [ -x "\${REA_CLI_ROOT}/node_modules/.bin/rea" ]; then
    _rea_preflight "\${REA_CLI_ROOT}/node_modules/.bin/rea"
  elif [ -f "\${REA_CLI_ROOT}/dist/cli/index.js" ] && [ -f "\${REA_CLI_ROOT}/package.json" ] && grep -q '"name": *"@bookedsolid/rea"' "\${REA_CLI_ROOT}/package.json" 2>/dev/null; then
    _rea_preflight node "\${REA_CLI_ROOT}/dist/cli/index.js"
  elif command -v rea >/dev/null 2>&1; then
    _rea_preflight rea
  elif command -v npx >/dev/null 2>&1; then
    _rea_preflight npx --no-install @bookedsolid/rea
  else
    printf 'rea: cannot locate the rea CLI for preflight. Install locally (\`pnpm add -D @bookedsolid/rea\`) or set policy.review.local_review.mode=off.\\n' >&2
    exit 2
  fi
); then
  preflight_status=0
else
  preflight_status=\$?
fi
if [ "\$preflight_status" -ne 0 ]; then
  exit "\$preflight_status"
fi

if (
  if [ -x "\${REA_CLI_ROOT}/node_modules/.bin/rea" ]; then
    set -- "\${REA_CLI_ROOT}/node_modules/.bin/rea" hook push-gate "\$@"
  elif [ -f "\${REA_CLI_ROOT}/dist/cli/index.js" ] && [ -f "\${REA_CLI_ROOT}/package.json" ] && grep -q '"name": *"@bookedsolid/rea"' "\${REA_CLI_ROOT}/package.json" 2>/dev/null; then
    # rea's own repo (dogfood) — the package is not installed under
    # node_modules here because we ARE the package. The built CLI
    # entry point lives at dist/cli/index.js; node runs it directly.
    # Gate this branch on \`package.json\` declaring \`@bookedsolid/rea\` so a
    # consumer repo that happens to ship its own \`dist/cli/index.js\` does
    # not get this hook executing the consumer's unrelated build.
    set -- node "\${REA_CLI_ROOT}/dist/cli/index.js" hook push-gate "\$@"
  elif command -v rea >/dev/null 2>&1; then
    set -- rea hook push-gate "\$@"
  elif command -v npx >/dev/null 2>&1; then
    # Last resort: npx will resolve the package from npm or the cache.
    # Pass \`--no-install\` so a rare cache-cold machine surfaces a clear
    # error instead of silently downloading at push time.
    set -- npx --no-install @bookedsolid/rea hook push-gate "\$@"
  else
    printf 'rea: cannot locate the rea CLI. Install locally (\`pnpm add -D @bookedsolid/rea\`) or globally (\`npm i -g @bookedsolid/rea\`).\\n' >&2
    exit 2
  fi
  exec "\$@"
); then
  rea_status=0
else
  rea_status=\$?
fi
if [ "\$rea_status" -ne 0 ]; then
  exit "\$rea_status"
fi

# Extension-hook chaining: source every executable file under
# \`.husky/pre-push.d/\` in lexical order. Missing directory = no-op
# (backward compatible). Each fragment receives the original positional
# args from git's \`<remote-name> <remote-url>\` invocation. Non-zero exit
# from any fragment fails the push; this matches husky's normal hook
# chaining semantics.
#
# The git pre-push contract delivers refspecs on stdin. Once rea's body has
# consumed it (\`exec rea hook push-gate "\$@"\` reads stdin during \`runPushGate\`),
# subsequent fragments cannot replay it — that's by design: agents that need
# refspec data should run before rea, not after. Fragments that need ambient
# repo state can call \`git rev-parse\` themselves.
ext_dir="\${REA_ROOT}/.husky/pre-push.d"
if [ -d "\$ext_dir" ]; then
  # Collect fragments deterministically. POSIX sort orders the same way on
  # macOS (BSD sort) and Linux (GNU sort) for ASCII filenames; consumers who
  # name their fragments \`10-foo\` / \`20-bar\` get predictable ordering.
  for frag in "\$ext_dir"/*; do
    # Glob expands to itself when no matches — guard with -e.
    [ -e "\$frag" ] || continue
    # Skip non-files (directories, sockets) and non-executables. The
    # executable bit is the consumer's opt-in: dropping a non-executable
    # README into the dir does not become a hook.
    [ -f "\$frag" ] || continue
    [ -x "\$frag" ] || continue
    # Each fragment runs in its own subprocess with the original git args.
    # Failures propagate via \`set -eu\` above (loop body inherits, so any
    # non-zero exit blocks the push immediately).
    "\$frag" "\$@"
  done
fi

exit 0
`;

/** Fallback hook body — `.git/hooks/pre-push` in vanilla-git installs. */
export function fallbackHookContent(): string {
  return `#!/bin/sh
${FALLBACK_MARKER}
${HUSKY_GATE_BODY_MARKER}
#
# Fallback pre-push hook installed by \`rea init\` (vanilla git, no Husky).
# Do NOT edit by hand: re-run \`rea init\` or \`rea upgrade\` to refresh.
#
# Governance contract: HALT kill-switch check, then delegate to
# \`rea hook push-gate\`. The push-gate runs \`codex exec review --json\`
# against the diff and exits 0 (pass / empty-diff / disabled / skip),
# 1 (HALT — how we got here only when the file appeared mid-push),
# or 2 (blocked verdict, timeout, Codex error).

${BODY_TEMPLATE}`;
}

/** Husky hook body — `.husky/pre-push` when hooksPath=.husky. */
export function huskyHookContent(): string {
  return `#!/bin/sh
${HUSKY_GATE_MARKER}
${HUSKY_GATE_BODY_MARKER}
#
# Husky pre-push hook installed by \`rea init\` / \`rea upgrade\`. Do NOT
# edit by hand — the file is refreshed on every rea upgrade.
#
# Governance contract: HALT kill-switch check, then delegate to
# \`rea hook push-gate\`. See src/hooks/push-gate/index.ts.

${BODY_TEMPLATE}`;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * True when `content` starts with the exact rea fallback prelude (shebang
 * + v2 marker). Strict: the marker must be on line 2, nothing interposed,
 * no leading whitespace. Substring matches are deliberately rejected.
 */
export function isReaManagedFallback(content: string): boolean {
  if (!content.startsWith('#!/bin/sh\n')) return false;
  const secondLineEnd = content.indexOf('\n', 10);
  if (secondLineEnd < 0) return false;
  const secondLine = content.slice(10, secondLineEnd);
  return secondLine === FALLBACK_MARKER;
}

/**
 * True when `content` is a legacy fallback hook authored by an earlier rea
 * release: v3 (0.12.x — pre-extension body), v2 (0.11.x — broken
 * `exec $REA_BIN` body), or v1 (0.10.x — delegated to
 * `.claude/hooks/push-review-gate.sh`). Used by `rea upgrade` to migrate
 * — we overwrite these unconditionally because we control the entire
 * body shape.
 */
export function isLegacyReaManagedFallback(content: string): boolean {
  if (!content.startsWith('#!/bin/sh\n')) return false;
  const secondLineEnd = content.indexOf('\n', 10);
  if (secondLineEnd < 0) return false;
  const secondLine = content.slice(10, secondLineEnd);
  return (
    secondLine === LEGACY_FALLBACK_MARKER_V6 ||
    secondLine === LEGACY_FALLBACK_MARKER_V5 ||
    secondLine === LEGACY_FALLBACK_MARKER_V4 ||
    secondLine === LEGACY_FALLBACK_MARKER_V3 ||
    secondLine === LEGACY_FALLBACK_MARKER_V2 ||
    secondLine === LEGACY_FALLBACK_MARKER_V1
  );
}

/**
 * True when `content` carries the rea Husky gate markers in the canonical
 * positions — shebang on line 1, `HUSKY_GATE_MARKER` on line 2,
 * `HUSKY_GATE_BODY_MARKER` on line 3.
 *
 * Why three anchored lines instead of a substring search: the 0.10.x
 * implementation lived in ~2000 lines of structural parser because the old
 * body varied. The 0.11.0 body is hand-templated and stable — anchored
 * matching on three fixed lines closes the classification question with
 * six comparisons.
 */
export function isReaManagedHuskyGate(content: string): boolean {
  return hasHeaderMarkers(content, HUSKY_GATE_MARKER, HUSKY_GATE_BODY_MARKER);
}

/**
 * True when `content` is a legacy Husky gate from an earlier rea release:
 * v3 (0.12.x — pre-extension body), v2 (0.11.x — broken `exec $REA_BIN`
 * body), or v1 (0.10.x — bash core delegating). Used to trigger the
 * upgrade migration.
 */
export function isLegacyReaManagedHuskyGate(content: string): boolean {
  return (
    hasHeaderMarkers(content, LEGACY_HUSKY_GATE_MARKER_V5, LEGACY_HUSKY_GATE_BODY_MARKER_V5) ||
    hasHeaderMarkers(content, LEGACY_HUSKY_GATE_MARKER_V4, LEGACY_HUSKY_GATE_BODY_MARKER_V4) ||
    hasHeaderMarkers(content, LEGACY_HUSKY_GATE_MARKER_V3, LEGACY_HUSKY_GATE_BODY_MARKER_V3) ||
    hasHeaderMarkers(content, LEGACY_HUSKY_GATE_MARKER_V2, LEGACY_HUSKY_GATE_BODY_MARKER_V2) ||
    hasHeaderMarkers(content, LEGACY_HUSKY_GATE_MARKER_V1, LEGACY_HUSKY_GATE_BODY_MARKER_V1)
  );
}

function hasHeaderMarkers(content: string, header: string, body: string): boolean {
  if (!content.startsWith('#!/bin/sh\n')) return false;
  const lines = content.split('\n');
  // lines[0] = "#!/bin/sh"
  // lines[1] = header marker
  // lines[2] = body marker
  return lines[1] === header && lines[2] === body;
}

/**
 * True when `content` looks like a user-authored pre-push that still
 * invokes `rea hook push-gate` (a legitimate governance-carrying custom
 * hook). We don't attempt to parse control flow — the 0.10.x attempt at
 * that produced 800 lines of heuristics that still had gaps. Instead, we
 * match only on the substring `rea hook push-gate` preceded by one of
 * `exec`, `$(`, \``, `;`, or line-start whitespace. A comment containing
 * the phrase does NOT qualify (leading `#`).
 *
 * Governance-carrying is a soft signal: `rea doctor` uses it to print
 * "external (delegates to rea hook push-gate)" rather than "foreign".
 * `classifyPrePushInstall` maps it to "skip / active-pre-push-present"
 * — we don't overwrite consumer-authored hooks that respect the gate.
 */
export function referencesReviewGate(content: string): boolean {
  // Strip full-line comments before searching — the grep regex matches
  // whitespace-anchored phrases but not commented-out ones.
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    // Line starts with `#` (possibly leading whitespace)? comment — skip.
    if (/^\s*#/.test(rawLine)) continue;
    if (/(?:^|\s|;|`|\$\()\s*(?:exec\s+)?rea\s+hook\s+push-gate\b/.test(rawLine)) {
      return true;
    }
  }
  return false;
}

/**
 * True when `content` is a husky 9 auto-generated stub that delegates to
 * the canonical hook body via `.husky/_/h`.
 *
 * Husky 9 layout when `core.hooksPath=.husky/_`:
 *   .husky/<hookname>      — user/rea-authored body (committed, source of truth)
 *   .husky/_/<hookname>    — auto-generated stub git actually fires
 *   .husky/_/h             — runner that exec's `.husky/<hookname>`
 *
 * The stub body is a single non-comment line, e.g.
 *   . "${0%/*}/h"
 *   . "$(dirname -- "$0")/h"
 *
 * Without this detection `rea doctor` would classify `.husky/_/pre-push`
 * as foreign (no rea marker, no `rea hook push-gate` reference) even
 * though the hook git fires sources the canonical body that DOES carry
 * governance. The stub is the husky 9 indirection contract — treating it
 * as the active hook and following the source chain to the parent hook
 * resolves the false positive.
 *
 * Detection is conservative: any non-comment, non-blank, non-source line
 * disqualifies. We anchor on `$0` in the dirname expansion to confirm the
 * stub references self, and on the trailing `/h` segment to confirm it
 * sources the husky 9 runner. A user-authored shell script that happens
 * to dot-source a file does NOT match.
 */
export function isHusky9Stub(content: string): boolean {
  const lines = content.split(/\r?\n/);
  // Match a `.` (source) command whose argument is the husky 9 runner `h`
  // resolved relative to the stub's own location. The two shapes husky 9
  // generates:
  //   . "${0%/*}/h"                  — POSIX param expansion (current default)
  //   . "$(dirname -- "$0")/h"       — older variant still in the wild
  // We do NOT accept arbitrary `. <path>/h` because that would false-match
  // a user-authored hook that happens to source a file named `h`.
  const sourceLine = /^\.\s+(?:"\$\{0%\/\*\}\/h"|"\$\(dirname[^)]*\$0[^)]*\)\/h")\s*$/;
  let sawSource = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === '') continue;
    if (line.startsWith('#')) continue; // shebang, comment
    if (sawSource) return false; // any line after the source line disqualifies
    if (sourceLine.test(line)) {
      sawSource = true;
      continue;
    }
    return false;
  }
  return sawSource;
}

/**
 * Resolve a husky 9 stub at `<dir>/<hookname>` to the canonical hook
 * body at `<parent-of-dir>/<hookname>`. Returns null when the stub
 * lives at the filesystem root (no parent to walk to).
 */
export function resolveHusky9StubTarget(stubPath: string): string | null {
  const dir = path.dirname(stubPath);
  const parent = path.dirname(dir);
  if (parent === dir) return null;
  return path.join(parent, path.basename(stubPath));
}

// ---------------------------------------------------------------------------
// Hook resolution
// ---------------------------------------------------------------------------

/**
 * Read `core.hooksPath` via `git config --get`. Returns `null` when unset.
 */
async function readHooksPathFromGit(targetDir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', targetDir, 'config', '--get', 'core.hooksPath'],
      { encoding: 'utf8' },
    );
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export async function resolveHooksDir(
  targetDir: string,
): Promise<{ dir: string | null; configured: boolean }> {
  const configured = await readHooksPathFromGit(targetDir);
  if (configured === null) {
    return { dir: null, configured: false };
  }
  const absolute = path.isAbsolute(configured) ? configured : path.join(targetDir, configured);
  return { dir: absolute, configured: true };
}

/**
 * Resolve the absolute path git itself would fire for `hooks/<name>`. Works
 * across vanilla repos, linked worktrees (shared hooks dir), and submodules.
 */
async function resolveGitHookPath(targetDir: string, hookName: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', targetDir, 'rev-parse', '--git-path', `hooks/${hookName}`],
      { encoding: 'utf8' },
    );
    const trimmed = stdout.trim();
    if (trimmed.length === 0) return null;
    return path.isAbsolute(trimmed) ? trimmed : path.join(targetDir, trimmed);
  } catch {
    return null;
  }
}

async function resolveTargetHookPath(targetDir: string): Promise<{
  hookPath: string;
  hooksPathConfigured: boolean;
}> {
  const hooksInfo = await resolveHooksDir(targetDir);
  if (hooksInfo.configured && hooksInfo.dir !== null) {
    return {
      hookPath: path.join(hooksInfo.dir, 'pre-push'),
      hooksPathConfigured: true,
    };
  }
  const gitHookPath = await resolveGitHookPath(targetDir, 'pre-push');
  if (gitHookPath !== null) {
    return { hookPath: gitHookPath, hooksPathConfigured: false };
  }
  return {
    hookPath: path.join(targetDir, '.git', 'hooks', 'pre-push'),
    hooksPathConfigured: false,
  };
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export type ClassifyExistingHook =
  | { kind: 'absent' }
  | { kind: 'rea-managed' }
  | { kind: 'rea-managed-legacy-v1' }
  | { kind: 'rea-managed-husky' }
  | { kind: 'rea-managed-husky-legacy-v1' }
  | { kind: 'gate-delegating' }
  | { kind: 'foreign'; reason: string };

export async function classifyExistingHook(
  hookPath: string,
  options: { followHusky9Stub?: boolean } = {},
): Promise<ClassifyExistingHook> {
  const followStub = options.followHusky9Stub ?? true;
  let stat: fs.Stats;
  try {
    stat = await fsPromises.lstat(hookPath);
  } catch {
    return { kind: 'absent' };
  }
  if (stat.isDirectory()) return { kind: 'foreign', reason: 'is-directory' };
  if (stat.isSymbolicLink()) return { kind: 'foreign', reason: 'is-symlink' };
  if (!stat.isFile()) return { kind: 'foreign', reason: 'not-regular-file' };

  let content: string;
  try {
    content = await fsPromises.readFile(hookPath, 'utf8');
  } catch (e) {
    return {
      kind: 'foreign',
      reason: `read-error: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (isReaManagedHuskyGate(content)) return { kind: 'rea-managed-husky' };
  if (isLegacyReaManagedHuskyGate(content)) return { kind: 'rea-managed-husky-legacy-v1' };
  if (isReaManagedFallback(content)) return { kind: 'rea-managed' };
  if (isLegacyReaManagedFallback(content)) return { kind: 'rea-managed-legacy-v1' };
  if (referencesReviewGate(content)) return { kind: 'gate-delegating' };

  // Husky 9 indirection: when git fires `.husky/_/<hookname>` (auto-generated
  // stub) the body just sources `.husky/_/h` which exec's the canonical
  // `.husky/<hookname>`. Without this branch, doctor false-positives the stub
  // as foreign even though governance is intact via the source chain.
  // One level of follow only — never recurse stubs-of-stubs.
  if (followStub && isHusky9Stub(content)) {
    const target = resolveHusky9StubTarget(hookPath);
    if (target !== null) {
      return classifyExistingHook(target, { followHusky9Stub: false });
    }
  }
  return { kind: 'foreign', reason: 'no-marker' };
}

// ---------------------------------------------------------------------------
// Decision + install
// ---------------------------------------------------------------------------

export type InstallDecision =
  | { action: 'skip'; reason: 'active-pre-push-present'; hookPath: string }
  | { action: 'skip'; reason: 'foreign-pre-push'; hookPath: string }
  | { action: 'skip'; reason: 'kept-local-edits'; hookPath: string }
  | { action: 'skip'; reason: 'not-a-git-repo' }
  | { action: 'install'; hookPath: string }
  | { action: 'refresh'; hookPath: string };

export async function classifyPrePushInstall(targetDir: string): Promise<InstallDecision> {
  const { hookPath } = await resolveTargetHookPath(targetDir);
  const classification = await classifyExistingHook(hookPath);

  if (classification.kind === 'absent') {
    return { action: 'install', hookPath };
  }
  if (classification.kind === 'rea-managed' || classification.kind === 'rea-managed-legacy-v1') {
    return { action: 'refresh', hookPath };
  }
  if (
    classification.kind === 'rea-managed-husky' ||
    classification.kind === 'rea-managed-husky-legacy-v1'
  ) {
    // Canonical husky gate — never touched by the fallback installer. The
    // canonical copy module refreshes it.
    return { action: 'skip', reason: 'active-pre-push-present', hookPath };
  }

  // Non-rea file exists. Executable + references the gate → governance-
  // carrying; skip with 'active-pre-push-present'. Else foreign.
  let executable = false;
  try {
    const stat = await fsPromises.stat(hookPath);
    executable = stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    executable = false;
  }
  if (executable && classification.kind === 'gate-delegating') {
    return { action: 'skip', reason: 'active-pre-push-present', hookPath };
  }
  return { action: 'skip', reason: 'foreign-pre-push', hookPath };
}

export interface PrePushInstallResult {
  decision: InstallDecision;
  /** Path written, or under `dryRun` the path a real run would write. */
  written?: string;
  warnings: string[];
}

export interface InstallPrePushFallbackOptions {
  targetDir: string;
  /** Resolve and report the path a real run would write, but write nothing. */
  dryRun?: boolean;
  /**
   * Paths the caller decided to keep. The markers only cover the first lines;
   * an operator may have edited the body below them.
   */
  isKept?: (hookPath: string) => boolean;
}

/**
 * Install (or refresh) the `.git/hooks/pre-push` stub when there is no
 * active governance-carrying hook. Never overwrites foreign hooks. Does
 * nothing outside a real git repo: creating `.git/hooks/` there would make the
 * folder look like a repo.
 *
 * Concurrency: a proper-lockfile-based advisory lock on the git common-dir
 * serializes concurrent installs (two `rea init` runs in the same repo).
 * Atomicity: fresh installs use `link(2)` (atomic create-or-fail); refresh
 * uses `rename(2)` with a dev+ino+mtime guard against mid-write
 * replacement.
 */
export async function installPrePushFallback(
  options: InstallPrePushFallbackOptions,
): Promise<PrePushInstallResult> {
  const warnings: string[] = [];
  const notARepo = describeMissingGitRepo(options.targetDir);
  if (notARepo !== null) {
    warnings.push(`pre-push hook not installed: ${notARepo}`);
    return { decision: { action: 'skip', reason: 'not-a-git-repo' }, warnings };
  }
  const classify = async (): Promise<InstallDecision> => {
    const d = await classifyPrePushInstall(options.targetDir);
    return d.action !== 'skip' && options.isKept?.(d.hookPath) === true
      ? { action: 'skip', reason: 'kept-local-edits', hookPath: d.hookPath }
      : d;
  };
  if (options.dryRun === true) {
    const decision = await classify();
    return decision.action === 'skip'
      ? { decision, warnings }
      : { decision, written: decision.hookPath, warnings };
  }
  const lockDir = await resolveLockDir(options.targetDir);
  await fsPromises.mkdir(lockDir, { recursive: true });
  const release = await properLockfile.lock(lockDir, {
    retries: { retries: 6, minTimeout: 100, maxTimeout: 500 },
    realpath: false,
  });
  try {
    // Re-classify AFTER acquiring the lock — another installer or husky
    // postinstall might have written a hook while we waited.
    const decision = await classify();
    if (decision.action === 'skip') {
      if (decision.reason === 'foreign-pre-push') {
        warnings.push(
          `foreign pre-push at ${decision.hookPath} — leaving alone. Run \`rea doctor\` to see the governance gap.`,
        );
      }
      return { decision, warnings };
    }

    // Capture identity BEFORE writing, so the refresh path can detect a
    // concurrent modification between the lock-scoped re-classify and the
    // final rename.
    let guard: RefreshGuard = { kind: 'absent' };
    if (decision.action === 'refresh') {
      try {
        const st = await fsPromises.stat(decision.hookPath);
        guard = {
          kind: 'present',
          dev: st.dev,
          ino: st.ino,
          mtimeMs: st.mtimeMs,
          size: st.size,
        };
      } catch {
        // Vanished between classify and stat — downgrade to install.
        guard = { kind: 'absent' };
      }
    }

    await cleanupStaleTempFiles(decision.hookPath);
    await writeExecutable({
      dst: decision.hookPath,
      content: fallbackHookContent(),
      exclusive: decision.action === 'install',
      guard,
    });
    if (decision.action === 'refresh') {
      warn(`refreshed rea-managed pre-push at ${decision.hookPath}`);
    }
    return { decision, written: decision.hookPath, warnings };
  } finally {
    await release();
  }
}

async function resolveLockDir(targetDir: string): Promise<string> {
  // Lock at `${git-common-dir}/rea-prepush.lockdir` so concurrent installs
  // in the same repo (or across linked worktrees sharing the common dir)
  // serialize. Fall back to the target dir if git is unreachable.
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', targetDir, 'rev-parse', '--git-common-dir'],
      { encoding: 'utf8' },
    );
    const commonDir = stdout.trim();
    if (commonDir.length > 0) {
      const absolute = path.isAbsolute(commonDir) ? commonDir : path.join(targetDir, commonDir);
      return path.join(absolute, 'rea-prepush.lockdir');
    }
  } catch {
    // fall through
  }
  return path.join(targetDir, '.rea-prepush.lockdir');
}

// ---------------------------------------------------------------------------
// Atomic write
// ---------------------------------------------------------------------------

type RefreshGuard =
  | { kind: 'absent' }
  | { kind: 'present'; dev: number; ino: number; mtimeMs: number; size: number };

class RefreshRaceError extends Error {
  code = 'REA_REFRESH_RACE' as const;
  constructor(dst: string) {
    super(
      `refresh aborted: ${dst} was modified by another writer between ` +
        `classify and rename. Re-run \`rea init\` to re-evaluate.`,
    );
    this.name = 'RefreshRaceError';
  }
}

async function cleanupStaleTempFiles(dst: string): Promise<void> {
  const dir = path.dirname(dst);
  const prefix = `${path.basename(dst)}.rea-tmp-`;
  let entries: string[];
  try {
    entries = await fsPromises.readdir(dir);
  } catch {
    return;
  }
  const candidates = entries.filter((e) => e.startsWith(prefix));
  await Promise.all(
    candidates.map(async (name) => {
      const abs = path.join(dir, name);
      try {
        const st = await fsPromises.lstat(abs);
        if (!st.isFile()) return;
      } catch {
        return;
      }
      let body: string;
      try {
        body = await fsPromises.readFile(abs, 'utf8');
      } catch {
        return;
      }
      if (!body.startsWith('#!/bin/sh')) return;
      if (
        !body.includes(FALLBACK_MARKER) &&
        !body.includes(HUSKY_GATE_MARKER) &&
        !body.includes(LEGACY_FALLBACK_MARKER_V6) &&
        !body.includes(LEGACY_FALLBACK_MARKER_V4) &&
        !body.includes(LEGACY_HUSKY_GATE_MARKER_V4) &&
        !body.includes(LEGACY_FALLBACK_MARKER_V3) &&
        !body.includes(LEGACY_HUSKY_GATE_MARKER_V3) &&
        !body.includes(LEGACY_FALLBACK_MARKER_V2) &&
        !body.includes(LEGACY_HUSKY_GATE_MARKER_V2) &&
        !body.includes(LEGACY_FALLBACK_MARKER_V1) &&
        !body.includes(LEGACY_HUSKY_GATE_MARKER_V1)
      ) {
        return;
      }
      await fsPromises.unlink(abs).catch(() => undefined);
    }),
  );
}

async function verifyRefreshGuard(dst: string, guard: RefreshGuard): Promise<void> {
  if (guard.kind === 'absent') return;
  let current: fs.Stats;
  try {
    current = await fsPromises.stat(dst);
  } catch {
    throw new RefreshRaceError(dst);
  }
  if (
    current.dev !== guard.dev ||
    current.ino !== guard.ino ||
    current.mtimeMs !== guard.mtimeMs ||
    current.size !== guard.size
  ) {
    throw new RefreshRaceError(dst);
  }
}

interface WriteExecutableOptions {
  dst: string;
  content: string;
  exclusive: boolean;
  guard: RefreshGuard;
}

async function writeExecutable(opts: WriteExecutableOptions): Promise<void> {
  const dir = path.dirname(opts.dst);
  await fsPromises.mkdir(dir, { recursive: true });
  const rand = crypto.randomBytes(8).toString('hex');
  const tmp = path.join(dir, `${path.basename(opts.dst)}.rea-tmp-${rand}`);
  await fsPromises.writeFile(tmp, opts.content, { encoding: 'utf8', mode: 0o755 });
  try {
    await fsPromises.chmod(tmp, 0o755);
  } catch {
    // chmod may fail on filesystems that don't honor mode (Windows, some
    // network shares) — writeFile already set mode, move on.
  }
  try {
    if (opts.exclusive) {
      // Atomic create-or-fail. EEXIST → a racing writer won; give up.
      await fsPromises.link(tmp, opts.dst);
      await fsPromises.unlink(tmp).catch(() => undefined);
      return;
    }
    // Refresh path: verify guard, then rename. Guard detection closes the
    // classify→rename window.
    await verifyRefreshGuard(opts.dst, opts.guard);
    await fsPromises.rename(tmp, opts.dst);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (opts.exclusive && (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS')) {
      // Cross-device or unsupported link(2). Fall back to copyFile with
      // EXCL flag — strictly worse (observable empty/partial window) but
      // better than refusing the install on network mounts.
      await fsPromises.copyFile(tmp, opts.dst, fs.constants.COPYFILE_EXCL);
      await fsPromises.unlink(tmp).catch(() => undefined);
      return;
    }
    if (!opts.exclusive && code === 'EXDEV') {
      await verifyRefreshGuard(opts.dst, opts.guard);
      await fsPromises.copyFile(tmp, opts.dst);
      await fsPromises.unlink(tmp).catch(() => undefined);
      return;
    }
    await fsPromises.unlink(tmp).catch(() => undefined);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Doctor seam
// ---------------------------------------------------------------------------

export interface PrePushCandidate {
  path: string;
  exists: boolean;
  executable: boolean;
  /** The marker classification of the file (if it exists). */
  kind?: ClassifyExistingHook['kind'];
  /** True when a rea-authored marker is present. */
  reaManaged?: boolean;
  /** True when the body contains `rea hook push-gate`. */
  delegatesToGate?: boolean;
}

export interface PrePushDoctorState {
  ok: boolean;
  activePath: string | null;
  /**
   * Foreign file detected at the active path — present + executable but
   * neither rea-managed nor gate-delegating. Treated as a hard fail
   * (silent-bypass risk).
   */
  activeForeign: boolean;
  candidates: PrePushCandidate[];
}

/**
 * Read-only probe used by `rea doctor`. Inspects every plausible hook
 * location and reports whether governance is active.
 */
export async function inspectPrePushState(targetDir: string): Promise<PrePushDoctorState> {
  const configured = await readHooksPathFromGit(targetDir);
  const activePathResult = await resolveTargetHookPath(targetDir);

  // Candidate list is the active path plus the "other" canonical locations
  // (`.husky/pre-push` and `.git/hooks/pre-push`). Deduplicate by absolute
  // path — worktree shared hooks means two candidates can resolve to the
  // same file.
  const candidatePaths = new Set<string>();
  candidatePaths.add(activePathResult.hookPath);
  candidatePaths.add(path.join(targetDir, '.husky', 'pre-push'));
  // `.git/hooks/pre-push` via git's actual resolution (worktree-safe).
  const gitHookPath = await resolveGitHookPath(targetDir, 'pre-push');
  if (gitHookPath !== null) candidatePaths.add(gitHookPath);

  const candidates: PrePushCandidate[] = [];
  for (const p of candidatePaths) {
    const cand: PrePushCandidate = {
      path: p,
      exists: false,
      executable: false,
    };
    try {
      const st = await fsPromises.stat(p);
      cand.exists = st.isFile();
      cand.executable = cand.exists && (st.mode & 0o111) !== 0;
    } catch {
      // absent
    }
    if (cand.exists) {
      const cls = await classifyExistingHook(p);
      cand.kind = cls.kind;
      cand.reaManaged =
        cls.kind === 'rea-managed' ||
        cls.kind === 'rea-managed-husky' ||
        cls.kind === 'rea-managed-legacy-v1' ||
        cls.kind === 'rea-managed-husky-legacy-v1';
      cand.delegatesToGate = cls.kind === 'gate-delegating';
    }
    candidates.push(cand);
  }

  const active = candidates.find((c) => c.path === activePathResult.hookPath);
  const activeIsGovernance =
    active !== undefined &&
    active.exists &&
    active.executable &&
    (active.reaManaged === true || active.delegatesToGate === true);
  const activeForeign =
    active !== undefined &&
    active.exists &&
    active.executable &&
    active.reaManaged !== true &&
    active.delegatesToGate !== true;

  // Silence `configured` unused warning — it's semantically relevant even if
  // we don't surface it in state today (doctor may consume later).
  void configured;

  return {
    ok: activeIsGovernance,
    activePath: activePathResult.hookPath,
    activeForeign,
    candidates,
  };
}
