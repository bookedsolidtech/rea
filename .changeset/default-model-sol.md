---
'@bookedsolid/rea': patch
---

Codex reviews default to `gpt-6-sol` instead of `gpt-6-astra`.

- Projects without `review.codex_model` in `.rea/policy.yaml` now review with `gpt-6-sol`, then fall back to `gpt-5.5` and `gpt-5.4`. Astra is no longer a default or a fallback. A model set in the policy is used as before.
- The `rea-orchestrator` agent and the docs no longer suggest running `codex` directly. Without a model, that uses the default in `~/.codex/config.toml`.
