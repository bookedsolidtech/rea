---
'@bookedsolid/rea': patch
---

[security] With the G2 gate enforced and no rea CLI, shell commands such as `cat` and `ls` are refused again.

0.54.3 let a few read-only commands through in that state, by name. A shell function or alias can have the same name and do something else, and a hook cannot see it. Only the install that restores the CLI is let through now. Projects that do not enforce `artifact_gates.g2_verify`, or whose CLI runs, are not affected.
