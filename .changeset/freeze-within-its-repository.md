---
'@bookedsolid/rea': patch
---

[security] A `HALT` or a rule counts only within its own repository.

Since 0.54.4, a call made from a directory in a different repository than the session's project was also refused by that repository's `HALT`. As before 0.54.4, only the session's repository decides. Its nested projects and worktrees still count.

`rea hook scan-bash`, called directly, now also applies the path rules of a plain subfolder with its own policy, like the hooks do.
