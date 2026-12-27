---
'@bookedsolid/rea': patch
---

`billing-cap-halt` no longer blocks harmless calls when the installed rea CLI cannot run.

With `node` missing from PATH, or a CLI that fails the sandbox check, any tool output that mentioned a phrase such as "spending cap" was refused. Now only a failed Bash command with a billing error on stderr is. Without both `node` and `jq`, a Bash command that mentions such a phrase is still refused.
