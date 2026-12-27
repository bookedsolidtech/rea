---
'@bookedsolid/rea': patch
---

[security] An enforced G2 gate could be skipped when the rea install failed the sandbox check.

With `artifact_gates.g2_verify.mode: enforce`, writes to the task store were allowed without verification if the installed rea CLI was rejected, for example because it was a link to a folder outside the project. The gate now treats this like a missing CLI: `enforce` refuses, and `shadow` warns and allows. Projects that do not turn this gate on are not affected.
