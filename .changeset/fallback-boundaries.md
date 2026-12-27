---
'@bookedsolid/rea': patch
---

[security] Four fixes for the hooks' own shell code.

- On a machine without `jq`, a hook could run a `json.py` from the current folder. Python now ignores that folder.
- Inside a repository with its own rea project, the hooks no longer look at a rea project in a parent repository at all. Before, its rules could count when `git` did not work.
- Two install commands allowed at the same moment could write audit records that both follow the same earlier one on Ubuntu 26.04. Its `mkdir` command can report success to both, so the lock now uses Node.
- Without a usable install, `dangerous-bash-interceptor` no longer refuses `npm view <package>`.
