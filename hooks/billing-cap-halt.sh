#!/bin/bash
# PostToolUse hook: billing-cap-halt.sh
# 0.51.0+ — Node-binary shim for `rea hook billing-cap-halt`.
#
# Spend-governance E1 seed (INCIDENT-2026-07-04, denial-of-wallet). Fires
# on every Bash PostToolUse. The real logic lives in
# `src/hooks/billing-cap-halt/index.ts`: it scans a FAILED command's stderr
# for a provider-specific BILLING-CLASS signature (spending cap / prepayment
# credits depleted / credit balance is too low / insufficient_quota —
# TERMINAL, distinct from a retryable 429; generic 402/"payment required"
# and "billing … limit" are a known gap until PR2's endpoint scoping) and,
# per `policy.spend_governance.billing_error_response`,
# writes `.rea/HALT` (the existing kill-switch every middleware + hook
# respects). The CLI is authoritative on CHANNEL selection (stderr always,
# stdout only on failure; never the command text or successful stdout);
# this shim's coarse keyword pre-gate is only a superset relevance filter.
#
# # Fail posture — FAIL-CLOSED (SHIM_FAIL_OPEN=0)
#
# A billing reflex that silently disappears is the incident. So when the
# rea CLI is unreachable AND the payload carries a billing signature, this
# shim refuses loudly (banner + exit 2) rather than passing through. That
# is the whole point: the one place we must NOT fail-open is the spend
# wall. The payload-integrity failure mode (malformed JSON) is fail-SAFE
# and handled inside the CLI body (exit 0, no freeze) — see its header.
#
# # Relevance pre-gate (cost + fail-closed shaping)
#
# `shim_is_relevant` lower-cases the raw payload and looks for a COARSE
# SUPERSET of the billing phrases the CLI's `BILLING_RE` can match. When
# none is present the shim exits 0 immediately WITHOUT spawning node — so
# the common case (ordinary Bash output) costs nothing. When a keyword IS
# present the shim proceeds to the CLI for a precise match; and if the CLI
# is missing at that point, the FAIL_OPEN=0 no-CLI terminal fires the
# fail-closed banner. The keyword set MUST stay a superset of `BILLING_RE`
# — any phrase the CLI can match must also trip this coarse gate, or a
# real signal could be dropped before the CLI ever sees it.
#
# # bash 3.2 (macOS default) compatible.

set -uo pipefail

# shellcheck source=_lib/halt-check.sh
source "$(dirname "$0")/_lib/halt-check.sh"
check_halt
REA_ROOT=$(rea_root)

SHIM_NAME="billing-cap-halt"
SHIM_INTRODUCED_IN="0.51.0"
SHIM_FAIL_OPEN=0
SHIM_REFUSAL_NOUN="the billing-cap-halt reflex"

# Shared coarse billing-keyword match. Superset of the CLI's BILLING_RE
# (never narrower — an under-trigger would be a missed billing halt).
# Used ONLY by the CLI-PRESENT relevance pre-gate (`shim_is_relevant`),
# where an over-trigger just spawns the CLI (which then applies the precise
# channel-restricted BILLING_RE and no-ops on benign input) — cheap, and
# breadth is REQUIRED so the perf gate never drops a real signal.
# Takes already-lower-cased text on $1. bash 3.2 `case` glob match.
_billing_kw_match() {
  case "$1" in
    *"spending cap"*) return 0 ;;
    *"prepayment credit"*) return 0 ;;
    *"credit balance"*) return 0 ;;
    *"insufficient"*) return 0 ;;
  esac
  return 1
}

# PROVIDER-SPECIFIC billing match — the full multi-word phrases from the
# CLI's BILLING_RE, matched as complete substrings. Used ONLY by the
# CLI-MISSING fail-closed path, where an over-trigger causes a FALSE HALT
# (exit 2) with no CLI to disambiguate.
#
# History of the precision/recall tuning:
#   - round-2 P2: a BARE-WORD set (`insufficient`, `billing`) false-blocked
#     `insufficient permissions` / a failed `cat billing-report.txt`.
#   - round-3 P1: a too-narrow set dropped walls the CLI matched.
#   - round-7 P2: `payment required` / `insufficient funds|credits|balance`
#     are ambiguous (paywall/402 + business-domain output), so BILLING_RE
#     itself dropped them — this set mirrors that. Until PR2's endpoint
#     scoping, only unambiguous PROVIDER billing walls fail closed.
# MUST stay in sync with BILLING_RE (`src/hooks/billing-cap-halt/index.ts`)
# — the parity test in `billing-cap-halt-shim.test.ts` enforces it. Takes
# already-lower-cased text on $1. bash 3.2 `case`.
_billing_kw_strict() {
  # ERE MIRROR of the CLI's BILLING_RE (src/hooks/billing-cap-halt/
  # index.ts), so the CLI-missing path catches the SAME provider walls the
  # compiled hook does. Neither matches a bare "billing … limit exceeded":
  # see KNOWN GAP in that file. bash 3.2 `=~` uses ERE; the pattern is
  # lower-case because $1 is pre-lower-cased. MUST stay in sync with
  # BILLING_RE; the parity test enforces it.
  local re='spending cap|prepayment credits (are )?depleted|credit balance is too low|insufficient_quota'
  [[ "$1" =~ $re ]]
}

# Coarse JSON `tool_name` value extraction for the NO-NODE fail-closed path
# (no interpreter to JSON-parse robustly). PostToolUse payloads carry
# `"tool_name":"Bash"` / `"tool_name": "Write"` (whitespace optional around
# the colon). Prints the FIRST such value (a payload has one top-level
# tool_name) to stdout, or nothing when none is present/parseable.
# BSD+GNU-portable: `grep -Eo` (POSIX ERE, no GNU-only `-P`) + `sed -E`
# (never `sed -r`). Line-oriented: `[^"]*` cannot cross the closing quote,
# and grep matches within a line, so a multi-line payload still yields the
# intended field. LIMIT (documented, accepted): if untrusted stderr text
# literally embeds `"tool_name":"…"` BEFORE the real field, `head -n 1`
# could pick the wrong one — but JSON.stringify emits keys in insertion
# order (tool_name first), so the real field precedes any tool_response
# content. This coarseness only affects the no-node AND no-CLI window.
_coarse_tool_name() {
  printf '%s' "$INPUT" \
    | grep -Eo '"tool_name"[[:space:]]*:[[:space:]]*"[^"]*"' 2>/dev/null \
    | head -n 1 \
    | sed -E 's/.*:[[:space:]]*"([^"]*)"$/\1/'
}

# Artifact Gates §5 — the per-session TURN COUNTER lives in the CLI body and
# must run on EVERY tool call when a turn budget is configured. So this hook
# proceeds to the CLI whenever `spend_governance.turn_budget` is present,
# regardless of billing keywords. A single cheap grep (NO interpreter spawn);
# the CLI does the authoritative parse and no-ops if the block is malformed.
# When no turn_budget is configured (the common case) this returns 1 and the
# billing-keyword perf gate below decides — byte-identical to pre-feature, so
# ordinary output still never spawns the CLI. Over-trigger (a comment that
# merely says "turn_budget:") just spawns the CLI, which then no-ops — cheap.
#
# WORKTREE (codex round-25 F1): reads the POST-HANDOFF `REA_ROOT`, NOT
# `CLAUDE_PROJECT_DIR`. `shim_run` calls `shim_worktree_handoff` (step 2b)
# BEFORE the `shim_is_relevant` gate (step 3) that invokes this, so in a
# linked-worktree session `REA_ROOT` is the payload worktree — the SAME root
# the node hook's `readSpendGovernance` resolves from (payload cwd). Reading
# `CLAUDE_PROJECT_DIR` (the PRIMARY checkout) would skip turn-budget counting
# for a worktree that enables it only in its own `.rea/policy.yaml`.
_turn_budget_configured() {
  local pf="${REA_ROOT}/.rea/policy.yaml"
  [ -f "$pf" ] || return 1
  grep -qE 'turn_budget[[:space:]]*:' "$pf" 2>/dev/null
}

# Relevance pre-gate for the CLI-PRESENT path — a pure PERF optimization.
# Scans the whole lower-cased payload (a cheap superset); an over-trigger
# just spawns the CLI, which then applies the precise, channel-restricted
# BILLING_RE and no-ops on benign input. Never misses a real signal. Also
# proceeds unconditionally when a turn budget is configured (see
# `_turn_budget_configured`) so the CLI-body turn counter runs every call.
#
# This gate runs at shim-runtime STEP 3, BEFORE CLI resolution (step 4), so it
# cannot know whether `rea` is reachable. The turn-budget force therefore
# FAILS OPEN downstream: `shim_policy_short_circuit` (step 6, post-resolution)
# exits 0 for a turn-budget-forced payload with no billing keyword when the CLI
# is unavailable, so an opt-in counter never bricks a no-CLI session (round-30
# F2). A real billing keyword keeps the fail-closed posture.
shim_is_relevant() {
  if _turn_budget_configured; then
    return 0
  fi
  local lower=""
  lower=$(printf '%s' "$INPUT" | tr '[:upper:]' '[:lower:]' 2>/dev/null || printf '%s' "$INPUT")
  _billing_kw_match "$lower"
}

# CLI-MISSING fail-closed decision — must be CHANNEL-ACCURATE so a benign
# command whose TEXT or STDOUT merely mentions a billing phrase (`rg
# "billing" .`, `cat THREAT_MODEL.md`, or `grep -R "spending cap" docs
# missing_dir`) does NOT get a false refusal when the rea CLI is unbuilt
# (codex 0.51.0 round-1 P2 / round-4 P1). We use node (available in this
# runtime) ONLY to EXTRACT the same channel the TS hook scans — STDERR
# ONLY — then apply the shared strict phrase set. No BILLING_RE is
# duplicated into bash; the CLI stays the authoritative matcher when
# present. If node is unavailable we cannot isolate the channel, so we fall
# back to the coarse whole-payload scan against the STRICT set (fail-closed
# in a doubly-degraded no-node-no-CLI environment).
shim_cli_missing_relevant() {
  if ! command -v node >/dev/null 2>&1; then
    # Bash-ONLY scoping WITHOUT a JSON parser (mirrors the node path above
    # and the TS hook's `payloadToolName !== "Bash"` skip). Coarsely detect
    # the tool_name: a PROVABLY non-Bash tool has no shell stderr to bill on,
    # so it must NEVER fail closed — this is the codex round-52 P2 fix for
    # the widened PostToolUse/* matcher. EXACT value check (`!= "Bash"`), not
    # a substring, so a hypothetical `BashOutput` is not treated as Bash.
    local tname=""
    tname=$(_coarse_tool_name)
    if [ -n "$tname" ] && [ "$tname" != "Bash" ]; then
      # Determinable AND not Bash → NOT billing-relevant → no block.
      return 1
    fi
    # tname == "Bash"            → proceed with the coarse strict scan.
    # tname == "" (undeterminable — truly malformed / no top-level
    #             tool_name, no node) → KEEP today's doubly-degraded
    #             fail-closed coarse scan. That no-node-AND-no-CLI-AND-
    #             unparseable environment is out of scope to relax: a spend
    #             guard must not silently vanish there. Only the PROVABLY
    #             non-Bash case (above) becomes a skip; "can't tell" stays
    #             fail-closed.
    #
    # With jq, read the same channel as the node path below: the stderr of a
    # failed command. A payload jq cannot read keeps the coarse scan.
    local lower="" text="$INPUT" jq_err=""
    if [ -n "$tname" ] && command -v jq >/dev/null 2>&1 \
       && jq_err=$(printf '%s' "$INPUT" | jq -er '
         .tool_response as $r
         | if ($r | type) != "object" then ""
           elif ($r.success == false) or ($r.is_error == true) or ($r.isError == true)
             or ($r.error == true) or (($r.error | type) == "string" and $r.error != "")
             or ($r.interrupted == true)
             or any($r.exit_code, $r.exitCode, $r.code, $r.returncode, $r.status; type == "number" and . != 0)
           then ($r.stderr | if type == "string" then . else "" end)
           else "" end' 2>/dev/null); then
      text="$jq_err"
    fi
    lower=$(printf '%s' "$text" | tr '[:upper:]' '[:lower:]' 2>/dev/null || printf '%s' "$text")
    _billing_kw_strict "$lower"
    return $?
  fi
  local errout=""
  errout=$(printf '%s' "$INPUT" | node -e '
    let d="";
    process.stdin.on("data",c=>d+=c).on("end",()=>{
      let p; try { p = JSON.parse(d); } catch { process.exit(0); }
      if (!p || typeof p !== "object" || Array.isArray(p)) process.exit(0);
      // Bash-ONLY billing scan — mirrors the TS hook payloadToolName
      // !== "Bash" skip (src/hooks/billing-cap-halt/index.ts step 2b). A
      // non-Bash tool (Write/Edit/Read/…) has no shell command/stderr to
      // bill on, so it is NEVER billing-relevant: emit nothing → the strict
      // scan below sees empty input → not relevant → no fail-closed block.
      // EXACT value (not a substring) so a hypothetical `BashOutput` tool is
      // NOT treated as Bash. This is the CLI-missing parity for the widened
      // PostToolUse/* matcher (the turn COUNTER needs every tool; the
      // billing SCAN stays Bash-only) — without it a FAILING non-Bash tool
      // whose stderr merely contains a billing phrase would hard-block only
      // when the CLI is unavailable (codex round-52 P2).
      if (p.tool_name !== "Bash") process.exit(0);
      const tr = p.tool_response;
      // STDERR of a FAILED command only — mirrors the TS hook (round-4 +
      // round-7 P1/P3). Emit nothing on success so a passing command that
      // merely logs a phrase to stderr never fails closed. A bare-string
      // tool_response is stdout-equivalent (success) → contributes nothing.
      let stderr = "", errored = false;
      if (tr && typeof tr === "object" && !Array.isArray(tr)) {
        if (typeof tr.stderr === "string") stderr = tr.stderr;
        if (tr.success === false) errored = true;
        if (tr.is_error === true || tr.isError === true) errored = true;
        if (tr.error === true || (typeof tr.error === "string" && tr.error.length)) errored = true;
        if (tr.interrupted === true) errored = true;
        for (const k of ["exit_code","exitCode","code","returncode","status"]) if (typeof tr[k] === "number" && tr[k] !== 0) errored = true;
      }
      process.stdout.write(errored ? stderr : "");
    });
  ' 2>/dev/null) || return 0
  local lower=""
  lower=$(printf '%s' "$errout" | tr '[:upper:]' '[:lower:]' 2>/dev/null || printf '%s' "$errout")
  _billing_kw_strict "$lower"
}

# Policy short-circuit — honor an explicit OPT-OUT even when the CLI is
# unbuilt (codex round-8 P2). shim-runtime step 6 calls this BEFORE the
# CLI-missing / node-missing banners, using the CLI-independent policy
# reader (Tier 2 python3 / Tier 3 awk), so a repo that set
# `spend_governance.enabled: false` or `billing_error_response: off` no
# longer gets a fail-closed exit-2 refusal during the upgrade window.
#
# OPT-OUT semantics (mirrors readSpendGovernance): short-circuit (return 0
# → exit 0) ONLY on a POSITIVE opt-out. An absent block / unreadable value
# (e.g. a nested read the Tier 3 awk fallback can't resolve) is ON by
# default, so we return 1 and let the fail-closed relevance decision run —
# a spend guard must not vanish just because the value was unreadable.
shim_policy_short_circuit() {
  # ── F2 (codex round-30): turn-budget no-CLI FAIL-OPEN ──────────────────
  # An OPT-IN turn counter must NEVER brick a session. `shim_is_relevant`
  # forces the payload past the step-3 gate whenever a `turn_budget` is
  # configured — which, on a worktree / fresh clone that can't resolve `rea`
  # (REA_ARGV empty: unbuilt, node missing, or a sandbox refusal), would
  # otherwise fall through to the SHARED no-CLI refusal that runs AFTER this
  # callback (shim-runtime step 6b node-missing / step 7 sandbox-failed —
  # both exit 2 BEFORE the channel-accurate `shim_cli_missing_relevant`
  # billing check). With no CLI there is nothing to count, so a turn-budget-
  # forced payload that carries NO billing keyword must exit 0 HERE. Uses the
  # SAME coarse superset as `shim_is_relevant` (`_billing_kw_match`): its
  # absence means there is definitely no spend signal, so failing open is
  # safe; if a keyword IS present we fall through and the existing billing
  # posture decides (the BILLING path is unchanged — a real wall on no-CLI
  # still fails closed via the opt-out check + step-7 terminal). No node
  # spawn — grep + tr/case only.
  if [ "${#REA_ARGV[@]}" -eq 0 ] && _turn_budget_configured; then
    local _tb_lower=""
    _tb_lower=$(printf '%s' "$INPUT" | tr '[:upper:]' '[:lower:]' 2>/dev/null || printf '%s' "$INPUT")
    if ! _billing_kw_match "$_tb_lower"; then
      return 0
    fi
  fi

  # MISSING policy file → disabled, matching readSpendGovernance
  # (ENOENT → no rea config → no-op). Without this the CLI-missing path
  # would fail closed on a checkout that has the hook registered but no
  # policy file, diverging from the built hook (codex round-10 P3).
  #
  # WORKTREE (codex round-25 F1): use the POST-HANDOFF `REA_ROOT`, NOT
  # `CLAUDE_PROJECT_DIR`. This runs well after `shim_worktree_handoff`, so
  # `REA_ROOT` is the payload worktree — and it MUST match `policy_reader_get`
  # below, whose `_pr_policy_path` already resolves off `REA_ROOT`. Using
  # `CLAUDE_PROJECT_DIR` here was a split brain: the existence check probed
  # the PRIMARY checkout while the actual reads hit the worktree, so a
  # worktree that opts out (`enabled: false` / `off`) could still fail closed,
  # and a worktree-only policy could be misread as absent.
  local proj_dir="$REA_ROOT"
  if [ ! -e "$proj_dir/.rea/policy.yaml" ]; then
    return 0
  fi
  # shellcheck source=_lib/policy-reader.sh
  source "$(dirname "$0")/_lib/policy-reader.sh"
  local sg_enabled sg_mode
  # Short-circuit ONLY on a POSITIVE opt-out that we can read cleanly:
  # `enabled: false` or `billing_error_response: off`. Everything else —
  # `halt`, `warn`, an absent mode, OR a mode we could not resolve (flow-
  # form the Tier-3 awk fallback can't parse, or an unreadable policy) —
  # proceeds to the fail-closed refuse (codex round-13 P1). The shim cannot
  # DELIVER `warn` in the CLI-missing window (the advisory banner + audit
  # need the CLI), so on any uncertainty about the mode it errs toward
  # PROTECTION: a transient per-command exit-2 refuse (NOT a .rea/HALT
  # freeze) until the CLI is built and the TS hook takes over. Silently
  # disabling the refuse because a halt operator's mode line was unreadable
  # is the exact degraded window this path exists to protect.
  #
  # F1 (codex round-30): the billing opt-out must NOT silently kill the turn
  # counter. `runBillingCapHalt` runs the counter INDEPENDENT of billing mode
  # (and scopes the billing scan Bash-only), so when a `turn_budget` is
  # configured AND the CLI is resolvable (REA_ARGV populated → there is
  # something to forward to), we PROCEED (return 1) so the counter still runs
  # even though billing is off. We short-circuit (exit 0) only when BOTH the
  # billing reflex AND the turn budget are off — OR when the CLI is
  # unavailable (nothing to count; and billing is off, so no refuse either).
  sg_enabled=$(policy_reader_get spend_governance.enabled 2>/dev/null || true)
  if [ "$sg_enabled" = "false" ]; then
    if _turn_budget_configured && [ "${#REA_ARGV[@]}" -gt 0 ]; then
      return 1
    fi
    return 0
  fi
  sg_mode=$(policy_reader_get spend_governance.billing_error_response 2>/dev/null || true)
  if [ "$sg_mode" = "off" ]; then
    if _turn_budget_configured && [ "${#REA_ARGV[@]}" -gt 0 ]; then
      return 1
    fi
    return 0
  fi
  # No CLI can run (node missing, or the CLI failed the sandbox check): the
  # runtime refuses next without asking whether this was a billing failure.
  if [ "${#REA_ARGV[@]}" -eq 0 ] && ! shim_cli_missing_relevant; then
    return 0
  fi
  return 1
}

# shellcheck source=_lib/shim-runtime.sh
source "$(dirname "$0")/_lib/shim-runtime.sh"
shim_run
