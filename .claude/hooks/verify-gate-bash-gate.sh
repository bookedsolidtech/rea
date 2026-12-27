#!/bin/bash
# PreToolUse hook: verify-gate-bash-gate.sh
# 0.54.0+ — Node-binary shim for `rea hook verify-gate-bash-gate` (Artifact Gate G2, bash-tier).
#
# G2 verification-gate (Bash-tier): the editor-tier verify-gate.sh guards
# Write/Edit to `.rea/tasks.jsonl`, but a raw Bash redirect
# (`echo ... > .rea/tasks.jsonl`, `tee`, `cp`/`mv`) bypasses it. This shim
# forwards Bash commands to `rea hook verify-gate-bash-gate`, which — under
# `policy.artifact_gates.g2_verify.mode` shadow/enforce — refuses a shell write
# to the task store (the AST scanner resolves symlink aliases) and directs the
# agent to the sanctioned `rea tasks` CLI. The gate is policy-driven and
# DEFAULT-OFF, so this shim is FAIL-OPEN: a missing/unbuilt CLI must NOT block
# Bash in a repo that never opted in. Full logic in
# `src/hooks/verify-gate-bash-gate/index.ts`.
#
# # Relevance pre-gate (round-13 F3: MODE, not keywords)
#
# The pre-0.13 pre-filter forwarded only when the command text contained BOTH
# `tasks` and `jsonl` — UNSOUND for symlink aliases (`tee tasklog` names
# neither), so it short-circuited before the symlink-resolving AST scanner
# ran. This gate now keys on POLICY MODE instead: read
# `artifact_gates.g2_verify.mode` cheaply via the shared policy-reader; `off`
# (the default) → no-op, so an un-opted-in repo pays only one scalar read;
# `shadow`/`enforce` → forward the command to the CLI, which scans it (alias
# resolution included) regardless of keywords. Only opted-in repos pay the
# scan. Residual: a fully-dynamic write target that never names the store
# statically is still out of scope (documented in the CLI header).
#
# # When the CLI is missing under `enforce`
#
# Nothing can scan the command, so it is refused, with two exceptions: the
# package-manager installs of `_lib/bootstrap-allowlist.sh` (they restore the
# CLI; each allow is audited), and a single plain read-only command. An
# install runs the project's lifecycle scripts, which this shim cannot
# inspect. The refusal never depends on whether the text names the store.

set -uo pipefail

# shellcheck source=_lib/halt-check.sh
source "$(dirname "$0")/_lib/halt-check.sh"
check_halt
REA_ROOT=$(rea_root)

# shellcheck source=_lib/policy-reader.sh
source "$(dirname "$0")/_lib/policy-reader.sh"

SHIM_NAME="verify-gate-bash-gate"
SHIM_INTRODUCED_IN="0.54.0"
SHIM_FAIL_OPEN=1
SHIM_REFUSAL_NOUN="task-store write verification"
# round-53 P1: FAIL-OPEN by default (default-off gate), but when the repo has
# OPTED IN — artifact_gates.g2_verify.mode ∈ {shadow, enforce} — a
# missing/unbuilt/too-old CLI must NOT silently drop the gate. Fail CLOSED in
# that case so a raw Bash write to the task store cannot bypass an active G2.
SHIM_FAIL_CLOSED_WHEN_RELEVANT=1
SHIM_ACTIVE_GATE_KEY="g2_verify"

shim_is_relevant() {
  # Cheapest sound gate: policy MODE. `off`/absent/unreadable → not relevant
  # (no-op); only an explicit shadow/enforce opt-in forwards to the scanner.
  local mode
  mode=$(policy_reader_get artifact_gates.g2_verify.mode 2>/dev/null || true)
  case "$mode" in
    shadow | enforce) return 0 ;;
  esac
  # Another project around the call may want the check.
  mode=$(_shim_other_policy_values artifact_gates.g2_verify.mode 2>/dev/null || true)
  case "$mode" in
    *shadow* | *enforce*) return 0 ;;
  esac
  # round-53/54: policy_reader's awk tier (used when no CLI/python3 is present —
  # exactly the CLI-missing scenario this shim now fails CLOSED/WARNs on) is
  # BLOCK-FORM ONLY, so a nested inline flow map (`artifact_gates: { g2_verify:
  # { mode: enforce } }`) would read as `off` and short-circuit here before the
  # mode-aware fail-closed/shadow-warn logic ever runs. Fall back to the shared
  # robust gate-MODE detector (block + inline at any depth, enforce-bias on an
  # unparseable governed policy): shadow OR enforce → relevant (the CLI still
  # runs the scan under shadow — OBSERVE mode observes). `_shim_gate_mode` is
  # defined by shim-runtime.sh (sourced below) and resolved at call time.
  case "$(_shim_gate_mode)" in
    shadow | enforce) return 0 ;;
    *) return 1 ;;
  esac
}

# True when $1 is one command written in characters no shell expands, chains,
# quotes or redirects on. Listed one by one: ranges depend on the locale.
_vgb_is_plain() {
  case "$1" in
    "" | *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789\ ./_:,@=+-]*) return 1 ;;
  esac
  return 0
}

# True when plain command $1 is a tool that has no option to write a file or
# start a program, resolved from a system directory. git, find, sort, sed and
# rg are absent on purpose: each can do one or the other.
_vgb_is_read_only() {
  local IFS=$' \t\n'
  local -a argv
  read -ra argv <<<"$1"
  [ "${#argv[@]}" -gt 0 ] || return 1
  case "${argv[0]}" in
    cat | grep | head | ls | pwd | stat | tail | wc) ;;
    *) return 1 ;;
  esac
  case "$(type -P "${argv[0]}" 2>/dev/null)" in
    "/bin/${argv[0]}" | "/usr/bin/${argv[0]}") return 0 ;;
  esac
  return 1
}

# True when an install started in $1 uses REA_ROOT's own package.json, the
# one the allowlist checks: package managers take the nearest one.
_vgb_installs_in_root() {
  local dir root
  dir=$(cd "${1:-.}" 2>/dev/null && pwd -P) || return 1
  root=$(cd "$REA_ROOT" 2>/dev/null && pwd -P) || return 1
  while [ "$dir" != "$root" ]; do
    [ "$dir" != "/" ] || return 1
    if [ -e "$dir/package.json" ] || [ -L "$dir/package.json" ]; then
      return 1
    fi
    dir=$(dirname "$dir")
  done
  return 0
}

# Runs only when no CLI resolved. Returning 0 hands over to the mode-aware
# refusal (enforce) or warning (shadow) in shim_run.
shim_cli_missing_relevant() {
  [ "$(_shim_gate_mode)" = "enforce" ] || return 0
  local cmd cwd
  if command -v jq >/dev/null 2>&1; then
    cmd=$(printf '%s' "$INPUT" | jq -r '.tool_input.command | strings' 2>/dev/null) || return 0
    cwd=$(printf '%s' "$INPUT" | jq -r '.cwd // "" | strings' 2>/dev/null) || return 0
  else
    cmd=$(_shim_payload_string tool_input.command 2>/dev/null) || return 0
    cwd=$(_shim_payload_string cwd 2>/dev/null) || return 0
  fi
  _vgb_is_plain "$cmd" || return 0
  if _vgb_is_read_only "$cmd"; then
    exit 0
  fi
  _vgb_installs_in_root "$cwd" || return 0
  # shellcheck source=_lib/bootstrap-allowlist.sh
  source "$(dirname "$0")/_lib/bootstrap-allowlist.sh"
  if _bootstrap_shim_pm_route "$SHIM_NAME" "$cmd" "$REA_ROOT"; then
    exit 0
  fi
  return 0
}

# shellcheck source=_lib/shim-runtime.sh
source "$(dirname "$0")/_lib/shim-runtime.sh"
shim_run
