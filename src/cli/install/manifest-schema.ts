/**
 * G12 — Install manifest schema.
 *
 * `rea init` writes `.rea/install-manifest.json` alongside `.rea/policy.yaml`.
 * `rea upgrade` reads it to classify each canonical shipped file as
 * `unmodified | drifted | removed-upstream` and decide what to do. `rea doctor
 * --drift` uses the same data.
 *
 * The manifest is strict (zod `.strict()`): unknown fields are rejected at load
 * time so a newer rea version writing new fields does not silently get
 * downgraded by an older rea.
 */

import { z } from 'zod';

export const MANIFEST_RELPATH = '.rea/install-manifest.json';

export const SourceKindSchema = z.enum([
  'hook',
  'agent',
  'command',
  // Process-spine skills (`spine/` → `.claude/skills/`). Distinct
  // source-kind from `command` so the spine payload carries its own
  // version-pin + drift scope, separate from the governance
  // `.claude/commands/`. Marker-managed, auto-update, drift-detected
  // exactly like commands/agents (see canonical.ts DirMapping).
  'skill',
  'husky',
  'claude-md',
  'settings',
]);

export type SourceKind = z.infer<typeof SourceKindSchema>;

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'expected lowercase hex sha256');

/**
 * Path validation for manifest entries. The manifest is attacker-controllable
 * (it lives in `.rea/install-manifest.json`, a regular repo file that a
 * compromised PR could mutate), so every entry path must be:
 *
 *   - relative (no leading `/` or drive letter)
 *   - free of `..` segments on either separator
 *   - free of ASCII control characters (including `\x1b` terminal escapes
 *     that could corrupt a doctor/upgrade report display)
 *   - either a canonical install path (plain relative path) or one of two
 *     synthetic entries: `CLAUDE.md#rea:managed:v1`,
 *     `.claude/settings.json#rea:desired`
 *
 * Absolute paths, parent-directory segments, and control chars all throw at
 * load time — before any write or delete runs against the entry.
 */
const ManifestPath = z
  .string()
  .min(1)
  .refine((p) => !/[\x00-\x1f\x7f]/.test(p), 'path contains control characters')
  .refine((p) => {
    // `#` is allowed only for the two synthetic entries (see canonical.ts).
    // Everything else must be a clean relative path with no `#` and no
    // absolute-path leading characters.
    if (p.includes('#')) return true;
    if (/^[A-Za-z]:[\\/]/.test(p)) return false; // windows drive letter
    if (p.startsWith('/') || p.startsWith('\\')) return false;
    const parts = p.split(/[\\/]/);
    return !parts.includes('..');
  }, 'path must be relative and must not contain `..` segments');

export const ManifestEntrySchema = z
  .object({
    path: ManifestPath,
    sha256: Sha256Hex,
    source: SourceKindSchema,
    mode: z.number().int().nonnegative().optional(),
  })
  .strict();

export type ManifestEntry = z.infer<typeof ManifestEntrySchema>;

/**
 * The `sha256` to record for a canonical file that is on disk.
 *
 * A manifest SHA means "these are bytes rea shipped", and `rea upgrade`
 * silently replaces any file that still matches it. So a file rea did not
 * write must never have its own SHA recorded. When the local bytes are not the
 * canonical ones, keep the last baseline rea recorded; with none, record the
 * canonical SHA. Either way the file keeps reading as locally modified on
 * every later run. No schema change: older rea versions read this correctly.
 *
 * `earlierSha` is an older version of the file that rea also shipped. Local
 * bytes that match it are rea's own if the manifest has no entry for the file.
 * With one, that baseline decides: someone may have put the older file back.
 *
 * Not for a file the current run wrote: a git-hook installer can write a body
 * that differs from the packaged copy. Record that file's on-disk SHA instead,
 * or the untouched hook would read as locally modified forever.
 */
export function baselineSha(input: {
  localSha: string;
  canonicalSha: string;
  prior: ManifestEntry | undefined;
  earlierSha?: string | undefined;
}): string {
  if (input.localSha === input.canonicalSha) return input.canonicalSha;
  if (input.prior) return input.prior.sha256;
  return input.localSha === input.earlierSha ? input.localSha : input.canonicalSha;
}

export const InstallManifestSchema = z
  .object({
    version: z.string().min(1),
    profile: z.string().min(1),
    installed_at: z.string().min(1),
    upgraded_at: z.string().min(1).optional(),
    bootstrap: z.boolean().optional(),
    files: z.array(ManifestEntrySchema),
  })
  .strict();

export type InstallManifest = z.infer<typeof InstallManifestSchema>;

export function parseManifest(raw: unknown): InstallManifest {
  return InstallManifestSchema.parse(raw);
}

export function serializeManifest(manifest: InstallManifest): string {
  return JSON.stringify(manifest, null, 2) + '\n';
}
