---
'@bookedsolid/rea': patch
---

[security] An enforced artifact gate could be read as off, and `rea upgrade` could overwrite files you had customized.

**Gate modes.** When the rea CLI cannot run, the installed hooks read the gate mode from `.rea/policy.yaml` themselves. If several gates were written on one line, each gate read the last mode on that line, so an `enforce` gate could be treated as `off`. An anchored value such as `mode: &active enforce` also read as `off`. Each gate now reads only its own mode.

**Customized files.** `rea upgrade` kept a file you had edited, but recorded your version as the one rea installed. The next upgrade then replaced it without asking. The manifest now only ever records content rea shipped, so an edited file under `.claude/` or `.husky/` stays yours through every later upgrade.

- Not covered: hooks in `.git/hooks/` or a custom `core.hooksPath` are still refreshed while they carry rea's marker lines, and `rea init` can still replace edited git hooks. Put your own checks in `.husky/<hook>.d/` instead of editing rea's files.

- **Before you upgrade:** if you already ran an earlier version of `rea upgrade` over customized files, commit them first. An older manifest may still list your version as rea's, and this upgrade cannot tell the difference. Compare afterwards and restore anything that was replaced.
- With no install manifest, files that differ from this release are now kept. Use `rea upgrade --interactive` or `--force` to take the shipped versions.

**Folders that are not git repositories.** `rea init` and `rea upgrade` no longer create `.git/hooks/` in a folder that is not a repository, and never install hooks into a parent repository. `rea doctor` names a leftover `.git` that git itself would reject. rea does not delete it.

**Projects inside projects.** Hooks no longer refuse commands in a subfolder that has its own `.rea/` but no rea install of its own. They now fall back to the session project's install. Which policy applies is unchanged. When they fall back, the path and task-store hooks also apply the session project's rules, so its own files stay protected. There, a shell command that writes files is allowed only in a simple form, such as `mkdir -p dir` or `echo text > file`; install rea in the subfolder to lift that limit. In a plain subfolder, a `.rea/` with neither `policy.yaml` nor `HALT` is no longer treated as a project.

**Shell redirects.** More forms of shell redirect are now checked as file writes.

**Skills.** The six process skills never loaded, because Claude Code only reads `.claude/skills/<name>/SKILL.md`. They now install as `/rea-grill`, `/rea-wayfinder`, `/rea-to-spec`, `/rea-to-tickets`, `/rea-implement` and `/rea-code-review`. They pre-approve only `rea tasks` commands. `rea upgrade` removes the old `.claude/skills/rea/*.md` files if you have not edited them; `rea upgrade --yes` leaves them, and `rea doctor` lists them. If `.claude/skills`, or one of these skill folders, is a symbolic link, rea skips the files behind it with a warning.

**Missing CLI.** In a git worktree, the check that lets an install command through now reads that worktree's `package.json` and records the event in the repository's shared audit log. If either that project or the session project has turned this allowance off, the install is refused. With the G2 gate enforced and no CLI, the hooks still refuse writes to the task store, but no longer block the install that would restore the CLI or, when `jq` is missing, unrelated file edits.
