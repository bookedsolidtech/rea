---
'@bookedsolid/rea': patch
---

[security] `.rea/registry.yaml` must now declare each server name only once.

TOFU trust is keyed by server name. When two entries shared a name, the trusted entry's fingerprint could admit the other entry even though its own fingerprint had drifted. The registry loader now refuses duplicate names, including disabled entries, and the TOFU gate refuses them independently.

If a registry declares a name twice, `rea serve` exits with an error naming the duplicate. Remove or rename one of the entries.
