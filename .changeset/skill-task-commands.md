---
'@bookedsolid/rea': patch
---

The process skills now use the task commands correctly, and `/rea-implement` and `/rea-code-review` run in a context of their own.

`/rea-to-spec` sets the spec on the task that `/rea-grill` already added instead of adding a second one. `/rea-implement`, `/rea-to-tickets` and `/rea-wayfinder` read dependencies with `rea tasks list --json`, because the plain list does not show them. The example for a dependent ticket now has `--requires-spec`. Small tasks without a spec, decision tickets and the tickets `/rea-wayfinder` creates now have complete steps from start to close.

The section that rea writes to `CLAUDE.md` now says to run `rea review` through the provider the repo uses.

`/rea-implement` now leaves a ticket open until `/rea-code-review` passes it, so the tickets it blocks stay blocked. The review also covers tickets without a spec. `/rea-to-tickets` closes the task for the whole goal once it is sliced.
