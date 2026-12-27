---
'@bookedsolid/rea': patch
---

[security] A plain subfolder's own `.rea/policy.yaml` was not enforced by most hooks.

A subfolder with its own `.rea/policy.yaml` but no `.git` of its own is governed by the project around it. Hooks read only that outer policy, so a rule that existed only in the subfolder did not apply. In a call made from such a folder, its rules are now applied as well: `blocked_paths`, `protected_writes`, the G2 task-store gate, `context_protection.delegate_to_subagent`, `block_ai_attribution` and its own `HALT`.

- The subfolder's rules can only refuse more. The outer project's rules always apply. Before this release, a subfolder that left `block_ai_attribution` or the G2 gate off could switch off the outer project's check for shell commands run inside it.
- rea's default protected paths now also cover the subfolder's own files, such as its `.rea/policy.yaml` and `.claude/settings.json`.
- Without git, a call made from the subfolder could read only the subfolder's policy. The rules and `HALT` of every rea project above it now apply too.
- In a session started inside the subfolder, the hooks that check these rules now also find the rea install of the project around it.
- When the rea CLI is missing or cannot run, path rules may not be checked for calls made from the subfolder.
- A subfolder with its own rea install needs this version there as well.
- Not covered: a call made from the outer project that targets the subfolder is still checked against the outer policy only. `review` settings belong to the whole repository, so the pre-push review check is unchanged.
- As in any project, a shell command that writes to a relative path is refused when the same path from the top of the subfolder is blocked, wherever in the subfolder it runs.
- Projects without nested rea policies behave as before.
