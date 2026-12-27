#!/usr/bin/env bash
# rea local-first pre-push template (0.26.0+).
#
# This is the SIMPLEST possible local-first pre-push body — pure
# delegation to `rea preflight --strict --operation push`. The real `.husky/pre-push`
# that `rea init`/`rea upgrade` writes is the canonical body in
# `src/cli/install/pre-push.ts::BODY_TEMPLATE`, which ALSO runs
# `rea preflight --strict --operation push` before the push-gate dispatch.
#
# Operators who want a minimal pre-push (no codex on push, just the
# local-review audit-log check) can replace their `.husky/pre-push`
# body with this one.
#
# Behavior:
#   - .rea/HALT present                     → exit 2 (kill-switch)
#   - policy.review.local_review.mode: off  → exit 0 (no-op)
#   - REA_SKIP_LOCAL_REVIEW=<reason> set    → exit 0 (audited)
#   - recent rea.local_review covers HEAD   → exit 0
#   - otherwise                             → exit 2 with helpful msg
#
# See docs/migration/0.26.0.md for the full enforcement story.
set -euo pipefail

# Resolve REA_ROOT — the consumer repo's root, used to locate a local
# rea binary. Git pre-push hooks cd into the repo root before invoking
# the hook, so `pwd` is the right answer here. We deliberately don't
# rely on `core.hooksPath` or `git rev-parse` so this template works
# under both vanilla git and husky 9 layouts.
REA_ROOT="$(pwd)"

# 0.54.0 round-35 P1: a linked worktree frequently has no local install
# (node_modules/dist live only in the PRIMARY checkout). Resolve the
# CLI from ONE seam: the worktree first, then the primary checkout
# (.git-file discriminator), then the PATH/npx tiers below unchanged.
# REA_ROOT itself stays the worktree — HALT and policy are resolved
# against it; only CLI dispatch follows REA_CLI_ROOT.
REA_CLI_ROOT="$REA_ROOT"
if [ ! -x "${REA_ROOT}/node_modules/.bin/rea" ] && [ ! -f "${REA_ROOT}/dist/cli/index.js" ] \
   && [ -f "${REA_ROOT}/.git" ]; then
  _rea_common_dir=$(git -C "$REA_ROOT" rev-parse --git-common-dir 2>/dev/null || true)
  case "$_rea_common_dir" in
    "") : ;;
    /*) : ;;
    *) _rea_common_dir="${REA_ROOT}/${_rea_common_dir}" ;;
  esac
  if [ -n "$_rea_common_dir" ]; then
    _rea_common=$(dirname "$_rea_common_dir")
    # Round-3 P2: verify the dirname candidate is the SAME repository
    # (its git-common-dir resolves to ours) — a bare/separate-git-dir
    # layout nesting metadata under an UNRELATED checkout must not have
    # its CLI executed against this repo's push.
    _rea_same_repo=0
    if [ -d "${_rea_common}/.rea" ] || [ -e "${_rea_common}/.git" ]; then
      _cc=$(git -C "$_rea_common" rev-parse --git-common-dir 2>/dev/null || true)
      case "$_cc" in "") : ;; /*) : ;; *) _cc="${_rea_common}/${_cc}" ;; esac
      if [ -n "$_cc" ]; then
        _x=$(cd "$_cc" 2>/dev/null && pwd -P) || _x="$_cc"
        _y=$(cd "$_rea_common_dir" 2>/dev/null && pwd -P) || _y="$_rea_common_dir"
        [ "$_x" = "$_y" ] && _rea_same_repo=1
      fi
    fi
    # Round-36 P2: a foreign nested checkout (verification failed) OR a
    # --separate-git-dir primary whose metadata is external — fall back
    # to git's first listed worktree (THIS repo's main one).
    if [ "$_rea_same_repo" = "0" ]; then
      _rea_common=$(git -C "$REA_ROOT" worktree list --porcelain 2>/dev/null \
        | sed -n 's/^worktree //p' | head -n 1)
    fi
    if [ -n "$_rea_common" ] && [ "$_rea_common" != "$REA_ROOT" ] \
       && { [ -d "${_rea_common}/.rea" ] || [ -e "${_rea_common}/.git" ]; } \
       && { [ -x "${_rea_common}/node_modules/.bin/rea" ] \
            || { [ -f "${_rea_common}/dist/cli/index.js" ] && [ -f "${_rea_common}/package.json" ] \
                 && grep -q '"name": *"@bookedsolid/rea"' "${_rea_common}/package.json" 2>/dev/null; }; }; then
      REA_CLI_ROOT="$_rea_common"
    fi
  fi
fi

# Round-27 F5 fix: inline the same rea-CLI resolution ladder used by
# the canonical BODY_TEMPLATE in src/cli/install/pre-push.ts. Pre-fix
# the body was `exec rea preflight --strict --operation push`, which assumed `rea` was
# on PATH. Git hooks run with the user's interactive PATH MINUS
# `node_modules/.bin` (npm doesn't extend PATH for hook subprocesses
# the way it does for `npm run` scripts), so devDependency-only
# installs got `rea: not found` on every push.
#
# Resolution order (matches BODY_TEMPLATE exactly):
#   1. ${REA_CLI_ROOT}/node_modules/.bin/rea  — local devDependency.
#   2. ${REA_CLI_ROOT}/dist/cli/index.js      — rea's own dogfood repo.
#   3. PATH-resolved rea                  — global install.
#   4. npx --no-install                    — last-resort npm cache hit.
# Round-34 F2 / round-50-51 P1 (mirrors round-32 F1 + round-50/51 in the
# canonical BODY_TEMPLATE of src/cli/install/pre-push.ts — these two are kept
# in sync BY HAND; they do NOT share a generator, so any change here must be
# replicated there and vice versa; the two `_rea_preflight` +
# `_rea_review_gate_active` pairs MUST be behaviorally identical). The
# `--operation` flag is NEWER than some resolvable rea binaries (a project
# pinned below this release, or a stale global/PATH install). Such a CLI exits
# `unknown option '--operation'` and would HARD-BLOCK every push.
# `_rea_preflight` tries the current invocation; on an unknown-option /
# unknown-command error it RETRIES the pre-0.26 `preflight --strict` form so
# the gate STILL RUNS on the older CLI.
#
# When even the retry is `unknown command` (a CLI too old to have `preflight`
# at ALL), the disposition is MODE-AWARE tri-state (round-54 — shadow is
# OBSERVE-ONLY and must NEVER block):
#   - review gate ENFORCE → FAIL CLOSED (exit 2 + CONFIG-ERROR).
#   - review gate SHADOW  → WARN to stderr + ALLOW (non-blocking).
#   - review gate OFF, or no policy file → ALLOW silently.
# A pure `unknown option` at the retry stage (flag mismatch on an otherwise
# preflight-capable CLI) ALWAYS allows regardless of mode. A GENUINE refusal
# (exit 2, no unknown-* marker) propagates unchanged. bash-3.2 / BSD-safe. $@ is
# the resolved CLI prefix.
#
# _rea_review_gate_mode: ECHOES the STRONGEST review-gate mode configured in
# THIS repo's LOCAL policy at ${REA_ROOT}/.rea/policy.yaml — `enforce`,
# `shadow`, or `off`. Mirrors the canonical resolveEffectiveReviewMode
# (src/cli/preflight.ts) by PRESENCE + PRECEDENCE, NOT strongest-wins
# (round-55 P1):
#   1. artifact_gates.g3_review.mode PRESENT (any value) → that value wins, even
#      when legacy says enforce (garbage/unrecognized g3 value → `enforce`).
#   2. else review.local_review.mode PRESENT → legacy vocab `off`/`enforced`:
#      `off` → off, ANY other value → `enforce`.
#   3. else BOTH keys ABSENT → the CLI's own default: `off` with an artifact_gates
#      block, whose g3_review defaults to off, and otherwise `enforce`. An old CLI
#      must not switch off the review of a repo that has a policy.
# REA_ROOT is the consumer repo root resolved above (`$(pwd)`); policy is
# per-worktree, so the LOCAL policy governs. Dependency-free (awk only),
# BSD/GNU/bash-3.2 safe, single pass. Detection recognizes each key's mode in
# (a) block form — the key on its own line with a `mode:` value on an indented
# line inside its block (indentation-disarmed so a sibling block's `mode:`
# cannot false-trip); OR (b) inline flow map on a SINGLE logical line at ANY
# nesting depth (`g3_review: { mode: off }`, `artifact_gates: { g3_review: {
# mode: off } }`). Value matching strips non-alpha so `off`, `"off"`,
# `enforced # note` all match. Wrapper dispositions: policy ABSENT → `off`
# (ALLOW); awk unavailable → `enforce` (cannot parse a governed policy → bias
# fail-CLOSED).
_rea_review_gate_mode() {
  _rea_pol="${REA_ROOT}/.rea/policy.yaml"
  [ -f "$_rea_pol" ] || { printf 'off'; return 0; }
  command -v awk >/dev/null 2>&1 || { printf 'enforce'; return 0; }
  _rea_m=$(awk '
    # Attributes each mode to the map that DIRECTLY holds it, so one gate can
    # never read a sibling, nested, commented or quoted mode. Flow maps go
    # through a character scanner (scan) whose state carries across lines:
    # d=depth, name[d]=current key, own[d]=key owning the map, st=0 reading a
    # key, 1 its value, 2 after it; sq[d]=1 in a sequence, whose items belong to
    # the key (sn[d]) that holds it. Block maps are tracked by indentation:
    # blk=wanted key, bi/ci=its and its children indent. A value may start on a
    # later line: pend=key still waiting for one, mp=gate whose mode is.
    function ind(str,   n){ n=0; while (substr(str,n+1,1)==" ") n++; return n }
    function trim(str){ sub(/^[ \t]+/,"",str); sub(/[ \t]+$/,"",str); return str }
    function props(str){ while (str ~ /^[&!]/) { if (!sub(/^[^ \t]*[ \t]+/,"",str)) return ""; } return str }
    function keyname(str){ str=trim(str); sub(/^\?([ \t]+|$)/,"",str); return trim(props(str " ")) }
    function bare(str,   b){ b=substr(str,1,1); return (b==DQ || b==SQ) ? substr(str,2,length(str)-2) : str }
    # An alias (*name) is not resolved. As a mode it counts as enforce. So does
    # one that can supply gate k while its mode is not spelled out: as the value
    # of k or artifact_gates, or merged (<<) into k, artifact_gates or the root.
    # inag/agi=inside artifact_gates and its indent, sib=indent of its gates,
    # mine=the current one is k, was=the value of such a key is still to come.
    function mayhold(line,k,   a,i,m,w,hit,scope){
      a=line; sub(/^[ \t]*/,"",a); if (a=="" || a ~ /^#/) return 0
      if (d>0 && q!="") { if (!(i=index(a,q))) return 0; a=substr(a,i+1) }
      # Unquote single words, which can be keys. Drop every other quoted text.
      while (match(a,"[" DQ SQ "][A-Za-z0-9_-]+[" DQ SQ "]")) a=substr(a,1,RSTART-1) substr(a,RSTART+1,RLENGTH-2) substr(a,RSTART+RLENGTH)
      gsub(DQ "[^" DQ "]*" DQ,"",a); gsub(SQ "[^" SQ "]*" SQ,"",a)
      if (match(a,"(^|[:,{[][ \t]*)[" DQ SQ "]")) a=substr(a,1,RSTART+RLENGTH-2)
      sub(/[ \t]#.*$/,"",a); sub(/[ \t]+$/,"",a); i=ind(line)-top
      while (sub(/:[ \t]+[&!][^ \t]*[ \t]+/,": ",a)) i=i  # anchors and tags
      w="(^|[^A-Za-z0-9_-])"; m="[ \t]*:[ \t]*[[]?[ \t]*[*][A-Za-z0-9_]"
      hit=(was && a ~ /^[*][A-Za-z0-9_]/)
      if (inag && i<=agi && a !~ /^[]}]/) inag=0
      if (a ~ (w "(artifact_gates|" k ")" m)) hit=1
      if (a ~ (w "(artifact_gates|" k ")[ \t]*:[ \t]*[{][^{}]*<<" m) || a ~ ("^[{][^{}]*<<" m)) hit=1
      if (a ~ (w "artifact_gates[ \t]*:")) { inag=1; agi=i; sib=-1; mine=0 }
      else if (inag && (sib<0 || i<=sib)) { sib=i; mine=(a ~ ("^" k "[ \t]*:")); if (agi==0) ag=1 }
      scope=(i==0 || (d==1 && name[0]=="") || (inag && (i<=sib || mine)))
      gsub(/[{][^{}]*[}]/,"",a)
      if (scope && a ~ (w "<<" m)) hit=1
      was=(a ~ (w "(artifact_gates|" k ")[ \t]*:$") || (scope && a ~ (w "<<[ \t]*:$")))
      return hit
    }
    # The quote that str opens and does not close, else "". ends: does str close it?
    function opens(str,   c){ c=substr(str,1,1); return ((c==DQ || c==SQ) && !ends(substr(str,2),c)) ? c : "" }
    function ends(str,c){ if (c==DQ) gsub(/\\./,"",str); else gsub(SQ SQ,"",str); return index(str,c)>0 }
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
        else if (c=="#" && (i==1 || substr(str,i-1,1) ~ /[ \t]/)) break
        else if (c=="{" || c=="[") {
          d++; sq[d]=(c=="["); tok=""
          if (c=="{" && d==2 && name[0]=="" && name[1]=="artifact_gates") ag=1
          own[d]=(st!=1 ? "" : sq[d] ? own[d-1] : name[d-1])
          name[d]=(st==1 && sq[d] ? name[d-1] : ""); sn[d]=name[d]; st=(sq[d] ? 1 : 0)
        }
        else if (c==":" && (st==0 || (sq[d] && st==1)) && tok !~ /(^|[ \t])[&!][^ \t]*$/) { name[d]=keyname(tok); tok=""; st=1 }
        else if (c==",") { endval(); name[d]=sn[d]; st=(sq[d] ? 1 : 0) }
        else if (c=="}" || c=="]") { endval(); d--; st=2; if (d==0) return }
        else tok=tok c
      }
      tok=tok " "
    }
    function open(key0,str){ d=0; own[0]=blk; name[0]=key0; st=1; tok=""; q=""; scan(str) }
    BEGIN { DQ=sprintf("%c",34); SQ=sprintf("%c",39); BS=sprintf("%c",92); d=0; q=""; blk=""; pend=""; mp=""; text=-1; top=-1; oq=""; seen=0; g3p=0; g3v=""; lgp=0; lgv="" }
    {
      sub(/\r$/,"")
      gsub(/!<[^>]*>/,"!t")
      if (oq!="") { if (ends($0,oq)) oq=""; next }  # inside a quoted scalar
      if (top<0 && $0 !~ /^[ \t]*(#|$)/ && $0 !~ /^(---|%)/) top=ind($0)  # indent of the root map
      if ((text<0 || ind($0)<=text) && mayhold($0,"g3_review")) al=1
      s=$0; sub(/^[ \t]*/,"",s)
      if (d>0) { if (substr(s,1,1)!="#" && named(s)) seen=1; scan($0); next }
      if (s=="" || substr(s,1,1)=="#") next
      i=ind($0)
      if (text>=0) {
        if (i>text) { if (mp!="") found(mp, classify(s)); mp=""; next }
        text=-1
      }
      sub(/^---[ \t]+/,"",s)
      while (s ~ /^-[ \t]/) { i++; s=substr(s,2); while (s ~ /^[ \t]/) { i++; s=substr(s,2) } }
      if (blk!="" && i<=bi) blk=""
      if (s ~ /^\?[ \t]/) { sub(/[ \t]#.*$/,"",s); pend=bare(keyname(s)); mp=""; next }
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
      oq=opens(r); sub(/^#.*/,"",r); sub(/[ \t]#.*$/,"",r)
      if (r ~ /^[|>][-+0-9]*[ \t]*$/) text=i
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
  ' "$_rea_pol" 2>/dev/null) || { printf 'enforce'; return 0; }
  case "$_rea_m" in
    enforce) printf 'enforce' ;;
    shadow) printf 'shadow' ;;
    *) printf 'off' ;;
  esac
}
_rea_preflight() {
  _pf_out=$("$@" preflight --strict --operation push 2>&1) && _pf_rc=0 || _pf_rc=$?
  if [ "$_pf_rc" -ne 0 ]; then
    case "$_pf_out" in
      *"unknown option"* | *"unknown command"*)
        _pf_out=$("$@" preflight --strict 2>&1) && _pf_rc=0 || _pf_rc=$?
        case "$_pf_out" in
          *"unknown command"*)
            # CLI lacks `preflight` entirely. Round-54 tri-state:
            #   enforce → FAIL CLOSED; shadow → WARN + ALLOW; off → ALLOW.
            case "$(_rea_review_gate_mode)" in
              enforce)
                printf 'rea: CONFIG-ERROR — pre-push blocked (fail-closed).\n' >&2
                printf '  The resolved rea CLI has no `preflight` command, but this repo has an\n' >&2
                printf '  ENFORCE review gate (review.local_review.mode or artifact_gates.g3_review.mode\n' >&2
                printf '  = enforce, the default). Refusing to push without a coverage check. Fix one:\n' >&2
                printf '    - upgrade rea (e.g. `npm i -g @bookedsolid/rea`), or\n' >&2
                printf '    - set the gate mode to `off` in .rea/policy.yaml, or\n' >&2
                printf '    - bypass this one push with REA_SKIP_LOCAL_REVIEW="<reason>".\n' >&2
                _pf_out=""; _pf_rc=2 ;;
              shadow)
                printf 'rea: WARN — review gate (shadow) could not run: resolved rea CLI has no `preflight` command; not blocking.\n' >&2
                _pf_out=""; _pf_rc=0 ;;
              *)
                _pf_out=""; _pf_rc=0 ;;
            esac
            ;;
          *"unknown option"*)
            # Pure flag incompatibility on a preflight-capable CLI — never block.
            _pf_out=""; _pf_rc=0 ;;
        esac
        ;;
    esac
  fi
  if [ -n "$_pf_out" ]; then printf '%s\n' "$_pf_out" >&2; fi
  return "$_pf_rc"
}
if (
  if [ -x "${REA_CLI_ROOT}/node_modules/.bin/rea" ]; then
    _rea_preflight "${REA_CLI_ROOT}/node_modules/.bin/rea"
  elif [ -f "${REA_CLI_ROOT}/dist/cli/index.js" ] \
     && [ -f "${REA_CLI_ROOT}/package.json" ] \
     && grep -q '"name": *"@bookedsolid/rea"' "${REA_CLI_ROOT}/package.json" 2>/dev/null; then
    # rea's own repo (dogfood) — the package is not installed under
    # node_modules here because we ARE the package. Gate this branch on
    # `package.json` declaring `@bookedsolid/rea` so a consumer repo that
    # happens to ship its own `dist/cli/index.js` does not get this hook
    # executing the consumer's unrelated build.
    _rea_preflight node "${REA_CLI_ROOT}/dist/cli/index.js"
  elif command -v rea >/dev/null 2>&1; then
    _rea_preflight rea
  elif command -v npx >/dev/null 2>&1; then
    # Last resort: npx will resolve the package from npm or the cache.
    # Pass `--no-install` so a rare cache-cold machine surfaces a clear
    # error instead of silently downloading at push time.
    _rea_preflight npx --no-install @bookedsolid/rea
  else
    printf 'rea: cannot locate the rea CLI for preflight. Install locally (`pnpm add -D @bookedsolid/rea`) or set policy.review.local_review.mode=off.\n' >&2
    exit 2
  fi
); then
  exit 0
else
  exit "$?"
fi
