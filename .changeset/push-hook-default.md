---
'@bookedsolid/rea': patch
---

[security] A pre-push hook could let a push through without checking for a review.

- `rea upgrade` installed an outdated `.husky/pre-push`. If the rea CLI it found had no `preflight` command (before 0.26), the hook skipped the review check. It now installs the current hook, which refuses the push. Run `rea upgrade` to get it; `rea init` leaves an existing `.husky/pre-push` in place.
- This also holds for a policy that does not set a review mode, because `enforced` is the default. Projects with `review.local_review.mode: off`, with an `artifact_gates` block that does not enable `g3_review`, or without a policy, are not affected.
- When the rea CLI is missing, the exception for the install that restores it no longer applies in a folder with its own `package.json`. Run the install from the top of the project.
- The `rea-wayfinder` skill no longer adds implementation tickets for gated work before the spec is ratified.
- `bootstrap_allowlist` opt-outs followed by a YAML comment are honored when the rea CLI is missing.
- Without a usable rea CLI, a gate whose mode comes from a YAML alias counts as `enforce`. It used to count as `off`.
