---
'@bookedsolid/rea': patch
---

Servers blocked by TOFU drift are now visible over MCP.

When a registry entry's fingerprint drifted, the gateway dropped the server and printed a banner to stderr only. An MCP client saw `downstreams: []` and `registered: 0`, and the `gateway.no_downstreams` log event claimed the registry had no servers. Nothing on the MCP side said that a server had been blocked or how to recover.

- `__rea__health` gains `blocked_servers[]` (`name`, `reason: "fingerprint_drift"`, `remediation`) and `summary.blocked`. Existing fields keep their meaning; `registered` still excludes blocked servers. The block is present with the default sanitized output and while HALT is active.
- While something is blocked, the `__rea__health` tool description and the MCP server `instructions` name the blocked servers. When nothing is blocked, both are unchanged.
- `gateway.no_downstreams`, and the error for a tool call when no server is available, now say that servers were blocked when that is the cause.

Drift can mean tampering, so the text asks a human to inspect the `.rea/registry.yaml` change before running `rea tofu accept`, and tells agents not to run it themselves. Commands, args, env, and fingerprints are not exposed, and list and name lengths are bounded. What the gate blocks is unchanged. Disabled servers that drifted are not reported, because they would not have connected anyway.
