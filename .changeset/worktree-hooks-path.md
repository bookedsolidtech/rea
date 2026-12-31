---
'@bookedsolid/rea': patch
---

- `rea doctor` warns when a linked worktree lacks the git hooks the primary checkout runs, because `core.hooksPath` is relative or the worktree has its own path. Git skips missing hooks silently, so commits and pushes from such a worktree were not gated. The README shows a `prepare` script that keeps the path absolute after husky resets it.
- `rea upgrade` no longer changes `upgraded_at` in the install manifest when nothing else changed.
