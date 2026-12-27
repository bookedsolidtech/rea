---
'@bookedsolid/rea': patch
---

[security] In a subfolder project, the rules of the project around it now hold without a usable rea install, and an install that is too old no longer skips rules.

- An install from before 0.54.4 reads the rules of one project only. When a subfolder project and the project around it both have rules, such an install now counts as missing. The message says which install to update.
- Without a usable install, the path hooks checked `blocked_paths` and `protected_writes` of the subfolder only. They now check those of the projects around it too.
- That check now also handles paths relative to the current folder, wildcards such as `*.pem`, links to a blocked folder, and different upper and lower case.
- The policy reader that hooks use when neither the CLI nor PyYAML is available now reads lists in brackets and nested lists. `rea doctor` says so.
- When the policy file exists but cannot be read, a hook or git hook that works without the CLI now treats its gate as `enforce` instead of `off`.
- `runtime.allow_global_cli: false` in a project around the subfolder now counts there too.
- Without a usable install, `dangerous-bash-interceptor` refuses the commands in `delegate_to_subagent` of every project and ignores case, so `Git push -f` is caught too. It now allows the audited package manager commands that the other hooks already allowed, such as `pnpm install`. Before, it refused the install that restores rea. `bootstrap_allowlist.enabled: false` in any project around the call turns that off, in every hook. Plain `git status`, `git log`, `git diff` and `git show` are allowed as well.
- The check that an install knows a hook no longer pipes the help text through `grep -q`, which could fail by chance on a busy machine and refuse a harmless command.
- Without a usable install and without `jq`, the hooks now read the command or path with python3 or Node instead of searching the whole payload.
