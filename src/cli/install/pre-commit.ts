/**
 * Pre-commit hook installer for the G1 spec-gate (Artifact Gates, 0.54.0+).
 *
 * The pre-commit hook invokes `rea gate spec-check`, which is a DEFAULT-OFF
 * deterministic gate (`policy.artifact_gates.g1_spec.mode` defaults to
 * `off`). Because the gate is off unless a consumer opts in, this installer
 * carries a SINGLE managed marker pair plus a foreign-hook guard — no
 * multi-version migration machinery (the marker is v1; v1 never shipped, so
 * there is no legacy install to migrate).
 *
 * ## Active-hooks-path resolution (round-12 F1)
 *
 * A hook is only useful at the path git actually fires. This installer
 * mirrors `installPrePushFallback`'s 4-case `core.hooksPath` resolution
 * EXACTLY so `artifact_gates.g1_spec.mode: enforce` gives real commit-time
 * protection in every install topology, not just Husky:
 *
 *   1. `core.hooksPath` unset (vanilla git)
 *        → install `.git/hooks/pre-commit` (via `git rev-parse --git-path
 *          hooks/pre-commit`). `.husky/pre-commit` is still shipped as the
 *          canonical source-of-truth copy (manifest-tracked, refreshed by
 *          `rea upgrade`'s reconcile loop) but git does not fire it.
 *   2. `core.hooksPath=.husky` (typical Husky 9)
 *        → install `.husky/pre-commit`.
 *   3. `core.hooksPath` set elsewhere with a foreign pre-commit present
 *        → leave it alone (foreign posture); `rea doctor` flags the gap.
 *   4. `core.hooksPath` set but the target dir has no pre-commit
 *        → install the managed hook there (that is where git looks).
 *
 * Reuses `resolveHooksDir` from `pre-push.ts`; `resolveGitHookPath` is
 * replicated here (it is `pre-push`-internal) so both installers derive the
 * active path identically.
 *
 * ## Install policy
 *
 *   - absent      → install the managed hook
 *   - rea-managed → refresh (idempotent — re-running produces the same file)
 *   - foreign     → leave alone; the operator wires the fragment themselves
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import type fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describeMissingGitRepo } from './git-repo.js';
import { resolveHooksDir } from './pre-push.js';

const execFileAsync = promisify(execFile);

/**
 * Header marker (line 2, immediately after the shebang) identifying a
 * rea-managed pre-commit hook. v1 — first release of the G1 spec-gate
 * pre-commit fragment.
 */
export const PRE_COMMIT_MARKER = '# rea:pre-commit-spec-gate v1';

/**
 * Body marker (line 3). A hook that carries the header marker but has an
 * emptied body is NOT classified as rea-managed — a real rea hook carries
 * both markers.
 */
export const PRE_COMMIT_BODY_MARKER = '# rea:pre-commit-body-v1';

/**
 * The POSIX-sh body. Mirrors the pre-push v6 CLI-resolution ladder — most
 * importantly the `REA_CLI_ROOT` worktree fallback — but stays minimal: HALT
 * is handled inside `rea gate spec-check` itself (it probes both roots), so
 * the body only resolves the rea CLI and dispatches. A missing CLI is
 * fail-OPEN here (exit 0) — the gate is default-off, so a consumer without a
 * built CLI must not have every commit blocked.
 *
 * ## Worktree fallback (round-12 F2)
 *
 * A linked worktree frequently has no local install — `node_modules/.bin/rea`
 * and `dist/cli/index.js` live only in the PRIMARY checkout. Without the
 * `REA_CLI_ROOT` seam the body would fall straight through to the fail-open
 * `exit 0` and the spec gate would silently never run in a worktree. Mirrors
 * `pre-push.ts`'s v6 body: resolve the CLI from the worktree first, then the
 * primary checkout (verified same-repository), then a global/PATH `rea`
 * (round-17 F2). Unlike pre-push there is NO `npx --no-install` tier, and the
 * gate FAILS OPEN (round-15 P1 + round-17 F2): every tier runs through
 * `_rea_spec_gate`, which blocks ONLY on a genuine G1 refusal (exit 2), so an
 * absent / too-old / broken CLI at any tier is `exit 0`, never a blocked commit.
 */
const BODY_TEMPLATE = `set -eu

# REA spec-gate (G1, Artifact Gates). The gate logic — staged-diff sizing,
# active-task + committed-spec resolution, off/shadow/enforce dispatch, and
# audit — lives in \`src/cli/gate.ts\` and is invoked via
# \`rea gate spec-check\`. This stub only resolves the rea CLI and dispatches.
#
# The gate is DEFAULT-OFF (policy.artifact_gates.g1_spec.mode defaults to
# off), so a missing CLI fails OPEN (exit 0) rather than blocking every
# commit on a repo whose CLI is not built.

REA_ROOT=\$(git rev-parse --show-toplevel 2>/dev/null || pwd)

# HALT freeze contract (round-18 F2). A frozen repo (\`.rea/HALT\` present) must
# refuse the commit with ZERO CLI dependency — the freeze has to hold even when
# the spec-gate ladder below fails OPEN (missing / too-old / foreign rea, fresh
# clone, unbuilt worktree). This mirrors \`hooks/_lib/halt-check.sh\`, which this
# standalone git hook cannot source: probe the LOCAL worktree root AND the
# COMMON (primary-checkout) root. The \`.git\`-is-a-FILE test is the cheap gate
# for "is this even a linked worktree" (plain checkouts pay only the -f test,
# zero git subprocesses). For the common root we use \`git worktree list
# --porcelain\` — its FIRST \`worktree \` line is the MAIN working tree. This is
# robust under \`--separate-git-dir\` / absorbed-submodule gitfiles, where
# \`dirname(git-common-dir)\` points at EXTERNAL metadata rather than the
# checkout (round-19 F1); it is the same fallback the pre-push REA_CLI_ROOT
# resolution uses. Every git call is \`|| true\`-guarded, so a broken/absent git
# degrades to a LOCAL-only probe. ABSENCE at both roots = fall through to the
# CLI ladder; this check never hard-fails a commit on its own. bash-3.2/BSD-safe.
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
    printf 'REA HALT: %s\\nAll commit operations suspended. Run: rea unfreeze\\n' \\
      "\$(head -c 1024 "\$_rea_hf" 2>/dev/null || echo 'Reason unknown')" >&2
    exit 2
  fi
  [ "\$REA_ROOT" = "\$_rea_halt_common" ] && break
done

# Round-12 F2 (worktree fallback, mirrors pre-push v6): a linked worktree
# frequently has no local install (node_modules/dist live only in the
# PRIMARY checkout). Resolve the CLI from ONE seam: the worktree first, then
# the primary checkout (.git-file discriminator, verified same-repository),
# then the in-project dist / global tier below. REA_ROOT itself stays the worktree
# — HALT and policy resolve against it inside \`rea gate spec-check\`; only CLI
# dispatch follows REA_CLI_ROOT.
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
    # Verify the dirname candidate is the SAME repository (its git-common-dir
    # resolves to ours) — a bare/separate-git-dir layout nesting metadata
    # under an UNRELATED checkout must not have its CLI executed against this
    # repo's commit.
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
    # A foreign nested checkout (verification failed) OR a --separate-git-dir
    # primary whose metadata is external — fall back to git's first listed
    # worktree (THIS repo's main one).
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

# FAIL OPEN (round-15 P1 + round-17 F2). The ONLY non-zero hook exit is a
# WORKING rea CLI — in-project OR global — actually running \`gate spec-check\`
# and G1 genuinely REFUSING, which the CLI signals with exit code 2 (see
# src/cli/gate.ts: enforce-block / UNCERTAIN-at-enforce → exitCode 2; off /
# shadow / pass → 0). Every "CLI missing / too-old / broken" path is exit 0 —
# the gate is DEFAULT-OFF and must be invisible until a repo opts in.
#
# \`_rea_spec_gate\` enforces that discipline uniformly across tiers: run the
# resolved CLI and block ONLY on exit 2. A too-old CLI without the \`gate\`
# subcommand errors with a NON-2 code (commander unknown-command → 1), so it
# fails OPEN. That exit-code discipline is exactly what lets the global/PATH
# tier be reintroduced here: round-15 removed the old on-PATH and
# network-auto-install fallbacks because they propagated a HARD non-zero on a
# fresh clone / too-old / cache-miss, bricking every commit. The
# network-auto-install fallback is NOT reintroduced (nothing is ever
# auto-fetched); only an ALREADY-INSTALLED global \`rea\` is reached, and only
# its genuine exit-2 refusal blocks. The dist tier stays guarded by the
# package.json name grep so a foreign \`dist/cli/index.js\` can never be invoked.
# Round-23 F2: a spec-gate PASS must FALL THROUGH to the pre-commit.d fragment
# chain below (not \`exit 0\` before it). So \`_rea_spec_gate\` RETURNS 0 on a
# pass OR any "CLI can't run this" (non-2) result, and only \`exit 2\`s on a
# GENUINE G1 refusal — a blocked commit must not run the consumer's fragments.
# round-53 P1 — gate-active detector for the "CLI cannot run G1" fail posture.
# Returns 0 (success) iff THIS repo's LOCAL policy at \${REA_ROOT}/.rea/policy.yaml
# configures an ACTIVE G1 gate (\`artifact_gates.g1_spec.mode\` shadow|enforce).
# Detection mirrors the pre-push gate-active awk EXACTLY (ONE rule across gates):
# an active mode in block form OR inline flow map at ANY nesting depth
# (\`artifact_gates: { g1_spec: { mode: enforce } }\`, \`g1_spec:{mode:enforce}\`).
# Value matching strips non-alpha so \`enforce\`, \`"enforce"\`, \`'enforce'\` match.
# Dispositions: policy ABSENT → 1 (no gate → keep fail-OPEN); active mode → 0
# (fail CLOSED); policy present but awk unavailable → 0 (cannot parse a governed
# policy → bias fail-CLOSED). bash-3.2 / BSD-safe, single pass.
# round-54 tri-state — gate-MODE detector for the "CLI cannot run G1" posture.
# ECHOES the G1 gate mode from THIS repo's LOCAL policy at
# \${REA_ROOT}/.rea/policy.yaml — \`enforce\`, \`shadow\`, or \`off\`
# (artifact_gates.g1_spec.mode). Same block+inline-flow-map awk as the pre-push
# review-gate detector (ONE rule across gates): mode in block form OR inline
# flow map at ANY nesting depth (\`artifact_gates: { g1_spec: { mode: enforce } }\`,
# \`g1_spec:{mode:enforce}\`); value strips non-alpha so \`enforce\`, \`"enforce"\`,
# \`'enforce'\` match. Dispositions (shadow is OBSERVE-ONLY, never blocks):
#   policy ABSENT / no g1_spec mode → \`off\`; shadow → \`shadow\`; enforce →
#   \`enforce\`; policy present but awk unavailable → \`enforce\` (cannot parse a
#   governed policy → bias fail-CLOSED). bash-3.2 / BSD-safe, single pass.
_rea_spec_gate_mode() {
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
      else if (inag && (sib<0 || i<=sib)) { sib=i; mine=(a ~ ("^" k "[ \\t]*:")) }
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
      return ""
    }
    function wanted(k){ return k=="g1_spec" }
    function named(str){ return index(str,"g1_spec")>0 }
    function found(k,m){ got=1; if (m=="enforce") best=2; else if (m=="shadow" && best<1) best=1 }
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
    BEGIN { DQ=sprintf("%c",34); SQ=sprintf("%c",39); BS=sprintf("%c",92); d=0; q=""; blk=""; pend=""; mp=""; text=-1; top=-1; oq=""; best=0; seen=0 }
    {
      sub(/\\r\$/,"")
      gsub(/!<[^>]*>/,"!t")
      if (oq!="") { if (ends(\$0,oq)) oq=""; next }  # inside a quoted scalar
      if (top<0 && \$0 !~ /^[ \\t]*(#|\$)/ && \$0 !~ /^(---|%)/) top=ind(\$0)  # indent of the root map
      if ((text<0 || ind(\$0)<=text) && mayhold(\$0,"g1_spec")) al=1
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
    # An unterminated flow map is an unparseable policy: if it names this gate,
    # bias fail-closed.
    END { if (best==2 || (d>0 && seen) || (al && !got)) print "enforce"; else if (best==1) print "shadow" }
  ' "\$_rea_pol" 2>/dev/null) || { printf 'enforce'; return 0; }
  case "\$_rea_m" in
    enforce) printf 'enforce' ;;
    shadow) printf 'shadow' ;;
    *) printf 'off' ;;
  esac
}

# Emit the G1 fail-closed CONFIG-ERROR (ENFORCE only). \$1 = the cause clause.
_rea_spec_config_error() {
  printf 'rea: CONFIG-ERROR — G1 spec gate blocked (fail-closed).\\n' >&2
  printf '  %s, but this repo has an ENFORCE G1 gate\\n' "\$1" >&2
  printf '  (artifact_gates.g1_spec.mode = enforce). Refusing the commit without a\\n' >&2
  printf '  spec check. Fix one:\\n' >&2
  printf '    - install/build rea (\`pnpm install && pnpm build\`, or \`npm i -g @bookedsolid/rea\`), or\\n' >&2
  printf '    - set the gate mode to \`off\` in .rea/policy.yaml.\\n' >&2
}

# round-54 tri-state "the CLI could not run G1" disposition. \$1 = cause clause.
#   enforce → CONFIG-ERROR + exit 2 (block the commit).
#   shadow  → one-line WARN + return 0 (OBSERVE-ONLY never blocks).
#   off / absent → return 0 silently.
# Bias enforce on an unparseable governed policy (see _rea_spec_gate_mode).
_rea_spec_cannot_run() {
  case "\$(_rea_spec_gate_mode)" in
    enforce) _rea_spec_config_error "\$1"; exit 2 ;;
    shadow) printf 'rea: WARN — G1 spec gate (shadow) could not run: %s; not blocking.\\n' "\$1" >&2; return 0 ;;
    *) return 0 ;;
  esac
}

# round-53/54. A genuine G1 refusal is exit 2 → block. Every "CLI can't run the
# gate" outcome routes through _rea_spec_cannot_run (mode-aware tri-state):
#   - \`unknown command\` (CLI too old to have \`gate spec-check\`);
#   - \`unknown option\` (flag mismatch on a gate-capable CLI) → ALWAYS return 0
#     (a flag incompat is not a "gate could not run" signal — never block);
#   - the \`*)\` catch-all (round-54 P2 finding 2): any OTHER non-2 error — node
#     missing for the dist path, a corrupted install, the command crashing
#     before it returns its own code — previously fail-open, silently disabling
#     an ENFORCE gate; now routed through the same mode logic.
# A pass / shadow-warn / off RETURNS 0 so control falls through to the fragment
# chain (round-23 F2); only a genuine refusal / enforce config-error \`exit 2\`s.
_rea_spec_gate() {
  _sg_out=\$("\$@" gate spec-check 2>&1) && _rc=0 || _rc=\$?
  if [ "\$_rc" -eq 0 ]; then
    [ -n "\$_sg_out" ] && printf '%s\\n' "\$_sg_out"
    return 0
  fi
  if [ "\$_rc" -eq 2 ]; then
    [ -n "\$_sg_out" ] && printf '%s\\n' "\$_sg_out" >&2
    exit 2
  fi
  case "\$_sg_out" in
    *"unknown command"*)
      _rea_spec_cannot_run 'the resolved rea CLI has no \`gate spec-check\` command' ;;
    *"unknown option"*)
      return 0 ;;
    *)
      [ -n "\$_sg_out" ] && printf '%s\\n' "\$_sg_out" >&2
      _rea_spec_cannot_run 'rea gate spec-check failed to run (unexpected error)' ;;
  esac
}

if [ -x "\${REA_CLI_ROOT}/node_modules/.bin/rea" ]; then
  _rea_spec_gate "\${REA_CLI_ROOT}/node_modules/.bin/rea"
elif [ -f "\${REA_CLI_ROOT}/dist/cli/index.js" ] && [ -f "\${REA_CLI_ROOT}/package.json" ] \\
     && grep -q '"name": *"@bookedsolid/rea"' "\${REA_CLI_ROOT}/package.json" 2>/dev/null; then
  _rea_spec_gate node "\${REA_CLI_ROOT}/dist/cli/index.js"
elif command -v rea >/dev/null 2>&1; then
  # Global / PATH rea (e.g. \`rea install --global\`). Reached only when no
  # in-project CLI resolved. Same exit-2-only discipline: a too-old or broken
  # global CLI fails OPEN; only a genuine G1 refusal (exit 2) blocks.
  _rea_spec_gate rea
else
  # No rea CLI anywhere. round-54 tri-state (mode-aware): enforce → FAIL CLOSED
  # (CONFIG-ERROR + exit 2); shadow → one-line WARN + ALLOW (observe-only never
  # blocks); off / absent → ALLOW silently. This PRESERVES round-15's fresh-clone
  # protection for the common default-off case (a missing CLI never bricks an
  # un-opted-in repo) while closing the opted-in ENFORCE fail-open. \`rea doctor\`
  # also warns. _rea_spec_cannot_run RETURNS 0 for shadow/off so control falls
  # through to the fragment chain.
  _rea_spec_cannot_run 'no rea CLI is installed or built'
fi

# Extension-hook chaining (round-23 F2, mirrors pre-push's \`.husky/pre-push.d/\`
# v4 / 0.13.0). Run every executable file under \`.husky/pre-commit.d/\` in
# POSIX-sorted lexical order (shell glob order). A missing directory is a no-op
# (backward compatible). A fragment's non-zero exit BLOCKS the commit (\`set -e\`
# propagates it) — same posture as pre-push. Reached only when the spec gate
# PASSED or failed open; a spec-gate refusal already \`exit 2\`'d above, so a
# blocked commit never runs fragments. Git passes no arguments to pre-commit,
# so fragments are invoked bare.
ext_dir="\${REA_ROOT}/.husky/pre-commit.d"
if [ -d "\$ext_dir" ]; then
  for frag in "\$ext_dir"/*; do
    # Glob expands to itself when the dir is empty — guard with -e.
    [ -e "\$frag" ] || continue
    # Only executable regular files are fragments; a non-exec README is inert.
    [ -f "\$frag" ] || continue
    [ -x "\$frag" ] || continue
    "\$frag"
  done
fi

exit 0
`;

/** The full pre-commit hook file content. */
export function preCommitHookContent(): string {
  return `#!/bin/sh
${PRE_COMMIT_MARKER}
${PRE_COMMIT_BODY_MARKER}
#
# Pre-commit hook installed by rea for the G1 spec-gate. Do NOT edit by
# hand — re-run the installer to refresh. See src/cli/gate.ts.

${BODY_TEMPLATE}`;
}

/**
 * True when `content` is a rea-managed pre-commit hook — shebang on line
 * 1, header marker on line 2, body marker on line 3. Strict anchored
 * matching (no substring search) so a comment mentioning the marker can't
 * reclassify a foreign hook.
 */
export function isReaManagedPreCommit(content: string): boolean {
  if (!content.startsWith('#!/bin/sh\n')) return false;
  const lines = content.split('\n');
  return lines[1] === PRE_COMMIT_MARKER && lines[2] === PRE_COMMIT_BODY_MARKER;
}

// ---------------------------------------------------------------------------
// Active-hooks-path resolution (round-12 F1) — mirrors pre-push.ts
// ---------------------------------------------------------------------------

/**
 * Resolve the absolute path git itself would fire for `hooks/pre-commit`.
 * Works across vanilla repos, linked worktrees (shared hooks dir), and
 * submodules. Replicated from `pre-push.ts` (there it is module-internal).
 */
async function resolveGitHookPath(targetDir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', targetDir, 'rev-parse', '--git-path', 'hooks/pre-commit'],
      { encoding: 'utf8' },
    );
    const trimmed = stdout.trim();
    if (trimmed.length === 0) return null;
    return path.isAbsolute(trimmed) ? trimmed : path.join(targetDir, trimmed);
  } catch {
    return null;
  }
}

/**
 * The 4-case resolution, identical in shape to
 * `pre-push.ts::resolveTargetHookPath`:
 *
 *   - `core.hooksPath` configured → `<hooksPath>/pre-commit`.
 *   - else, git resolvable        → `git rev-parse --git-path hooks/pre-commit`.
 *   - else (non-git / git failed) → `<targetDir>/.git/hooks/pre-commit`.
 */
export async function resolveTargetHookPath(
  targetDir: string,
): Promise<{ hookPath: string; hooksPathConfigured: boolean }> {
  const hooksInfo = await resolveHooksDir(targetDir);
  if (hooksInfo.configured && hooksInfo.dir !== null) {
    let dir = hooksInfo.dir;
    // Round-13 F1 — Husky 9 default layout: `core.hooksPath=.husky/_` points
    // at the GENERATED stub dir. git fires `.husky/_/pre-commit` (a stub that
    // sources `.husky/_/h`, which execs the USER hook `.husky/pre-commit`).
    // Writing a managed hook INTO `_/` would be (a) classified foreign and
    // skipped, and (b) clobbered by husky's stub regeneration. Install at the
    // USER hook path — the parent of the `_` stub dir — which the stub sources.
    if (path.basename(dir) === '_' && path.basename(path.dirname(dir)) === '.husky') {
      dir = path.dirname(dir);
    }
    return { hookPath: path.join(dir, 'pre-commit'), hooksPathConfigured: true };
  }
  const gitHookPath = await resolveGitHookPath(targetDir);
  if (gitHookPath !== null) {
    return { hookPath: gitHookPath, hooksPathConfigured: false };
  }
  return {
    hookPath: path.join(targetDir, '.git', 'hooks', 'pre-commit'),
    hooksPathConfigured: false,
  };
}

export type PreCommitDecision =
  | { action: 'install'; hookPath: string }
  | { action: 'refresh'; hookPath: string }
  | { action: 'skip'; reason: 'foreign-pre-commit'; hookPath: string }
  | { action: 'skip'; reason: 'kept-local-edits'; hookPath: string }
  | { action: 'skip'; reason: 'not-a-git-repo' };

/**
 * Classify the existing pre-commit at the path git actually fires for
 * `targetDir` (resolved via `resolveTargetHookPath`).
 */
export async function classifyPreCommit(targetDir: string): Promise<PreCommitDecision> {
  const { hookPath } = await resolveTargetHookPath(targetDir);
  let stat: fs.Stats;
  try {
    stat = await fsPromises.lstat(hookPath);
  } catch {
    return { action: 'install', hookPath };
  }
  // A symlink / directory / device at the hook path is foreign — never
  // written through (mirrors pre-push's non-regular-file refusal).
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { action: 'skip', reason: 'foreign-pre-commit', hookPath };
  }
  let content: string;
  try {
    content = await fsPromises.readFile(hookPath, 'utf8');
  } catch {
    return { action: 'skip', reason: 'foreign-pre-commit', hookPath };
  }
  if (isReaManagedPreCommit(content)) return { action: 'refresh', hookPath };
  return { action: 'skip', reason: 'foreign-pre-commit', hookPath };
}

export interface PreCommitInstallResult {
  decision: PreCommitDecision;
  /** Path written, or under `dryRun` the path a real run would write. */
  written?: string;
  warnings: string[];
}

/**
 * Install (or refresh) the managed pre-commit hook at the path git actually
 * fires (per `resolveTargetHookPath`). Never overwrites a foreign hook.
 * Writes atomically via a temp file + rename. Does nothing outside a real git
 * repo: there is no hook for git to fire, and creating `.git/hooks/` would make
 * the folder look like a repo.
 *
 * `isKept` names paths the caller decided to keep: the markers only cover the
 * first lines, so an operator may have edited the body below them.
 */
export async function installPreCommitHook(options: {
  targetDir: string;
  dryRun?: boolean;
  isKept?: (hookPath: string) => boolean;
}): Promise<PreCommitInstallResult> {
  const notARepo = describeMissingGitRepo(options.targetDir);
  if (notARepo !== null) {
    return {
      decision: { action: 'skip', reason: 'not-a-git-repo' },
      warnings: [`pre-commit hook not installed: ${notARepo}`],
    };
  }
  const decision = await classifyPreCommit(options.targetDir);
  if (decision.action === 'skip') {
    return { decision, warnings: [] };
  }
  if (options.isKept?.(decision.hookPath) === true) {
    return {
      decision: { action: 'skip', reason: 'kept-local-edits', hookPath: decision.hookPath },
      warnings: [],
    };
  }
  if (options.dryRun === true) {
    return { decision, written: decision.hookPath, warnings: [] };
  }
  const dir = path.dirname(decision.hookPath);
  await fsPromises.mkdir(dir, { recursive: true });
  const rand = crypto.randomBytes(8).toString('hex');
  const tmp = path.join(dir, `${path.basename(decision.hookPath)}.rea-tmp-${rand}`);
  await fsPromises.writeFile(tmp, preCommitHookContent(), { encoding: 'utf8', mode: 0o755 });
  try {
    await fsPromises.chmod(tmp, 0o755);
  } catch {
    /* filesystems that don't honor mode — writeFile already set it */
  }
  // Windows parity (round-44). POSIX `rename(2)` atomically REPLACES an
  // existing destination, but Windows `MoveFileEx` without
  // `MOVEFILE_REPLACE_EXISTING` fails with EEXIST/EPERM when `pre-commit`
  // already exists — the refresh path on a re-`rea init` / `rea upgrade` of a
  // repo that installed the hook once. Mirror the EXACT fallback
  // `writeSettingsAtomic` (settings-merge finding #8) and the pre-push
  // installer use: unlink the destination, then retry the rename. This opens a
  // tiny window where the hook is briefly absent, but a crash there leaves the
  // recoverable `.rea-tmp-*` artifact — strictly better than a failed refresh.
  // POSIX behavior is UNCHANGED (the first rename replaces atomically and the
  // catch never runs); the tmp was written mode 0o755, so the hook stays
  // executable.
  try {
    await fsPromises.rename(tmp, decision.hookPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST' && code !== 'EPERM') {
      await fsPromises.unlink(tmp).catch(() => undefined);
      throw err;
    }
    // Windows: destination exists and rename refuses to replace it. Remove and
    // retry. If the second rename also fails, propagate.
    await fsPromises.unlink(decision.hookPath);
    try {
      await fsPromises.rename(tmp, decision.hookPath);
    } catch (retryErr) {
      await fsPromises.unlink(tmp).catch(() => undefined);
      throw retryErr;
    }
  }
  return { decision, written: decision.hookPath, warnings: [] };
}
