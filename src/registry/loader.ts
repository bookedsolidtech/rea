/**
 * Registry loader — parses `.rea/registry.yaml`, validates with zod, and
 * caches the result with the same TTL + mtime-invalidation pattern as
 * `src/policy/loader.ts`. Keep the two loaders structurally similar; if one
 * gets a new invariant (e.g. cross-process locking), the other probably
 * needs it too.
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { Tier } from '../policy/types.js';
import { interpolateEnv } from './interpolate.js';
import type { Registry, RegistryReviewer, RegistryServer } from './types.js';

/**
 * Names declared more than once, each listed once. Trust, routing and the
 * downstream pool are all keyed by server name, so two entries that share a
 * name cannot be told apart after load.
 */
export function duplicateServerNames(servers: ReadonlyArray<{ name: string }>): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of servers) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return [...duplicates];
}

/**
 * Regex used to refuse passthrough of var names that look like secrets.
 * Explicit `env:` mapping is the escape hatch — if a user types the value into
 * the registry, the operator has consciously authorized it. Passthrough pulls
 * from the host environment silently, so we refuse secret-looking names there.
 */
const SECRET_NAME_HEURISTIC = /(TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL)/i;

const RegistryServerSchema = z
  .object({
    name: z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9-]*$/,
        'server name must be lowercase-kebab and cannot start with a dash',
      ),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    // Values may contain `${VAR}` placeholders (see `registry/interpolate.ts`)
    // which resolve at server-spawn time against rea-serve's own process.env.
    // We validate SYNTAX at load time by running a dry-run pass with an empty
    // host env — interpolateEnv throws on malformed syntax but treats missing
    // vars as runtime signal, not a load-time error. The runtime check lives
    // in `downstream.ts` where it can mark the affected server unhealthy
    // without taking down the gateway.
    env: z
      .record(z.string())
      .default({})
      .superRefine((raw, ctx) => {
        try {
          interpolateEnv(raw, {});
        } catch (err) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    env_passthrough: z
      .array(
        z
          .string()
          .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'env var name must match POSIX identifier syntax')
          .refine(
            (name) => !SECRET_NAME_HEURISTIC.test(name),
            (name) => ({
              message: `env_passthrough refuses secret-looking name "${name}" — use an explicit env: mapping instead`,
            }),
          ),
      )
      .optional(),
    tier_overrides: z.record(z.nativeEnum(Tier)).optional(),
    enabled: z.boolean().default(true),
  })
  .strict();

/**
 * G11.2: optional `reviewer:` pin at the registry top level. Values are
 * intentionally constrained to the two reviewers the selector knows how
 * to dispatch — an unknown string (e.g. a typo'd `claude_self`) is
 * rejected at parse time, same as `env_passthrough` does for secret-looking
 * names. If we grow a third reviewer, extend this enum alongside the
 * RegistryReviewer type.
 */
const RegistryReviewerSchema = z.enum(['codex', 'claude-self']);

const RegistrySchema = z
  .object({
    version: z.literal('1'),
    // Disabled entries count too: they are fingerprinted like enabled ones.
    servers: z
      .array(RegistryServerSchema)
      .default([])
      .superRefine((servers, ctx) => {
        for (const name of duplicateServerNames(servers)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `duplicate server name: ${name} (each server must have a unique name)`,
          });
        }
      }),
    reviewer: RegistryReviewerSchema.optional(),
  })
  .strict();

const DEFAULT_CACHE_TTL_MS = 30_000;
const REA_DIR = '.rea';
const REGISTRY_FILE = 'registry.yaml';

interface CacheEntry {
  registry: Registry;
  cachedAt: number;
  mtimeMs: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<Registry>>();

function registryPathFor(baseDir: string): string {
  return path.join(baseDir, REA_DIR, REGISTRY_FILE);
}

function stripUndefined(input: z.infer<typeof RegistrySchema>): Registry {
  const servers: RegistryServer[] = input.servers.map((s) => {
    const out: RegistryServer = {
      name: s.name,
      command: s.command,
      args: s.args,
      env: s.env,
      enabled: s.enabled,
    };
    if (s.env_passthrough !== undefined) out.env_passthrough = s.env_passthrough;
    if (s.tier_overrides !== undefined) out.tier_overrides = s.tier_overrides;
    return out;
  });
  const out: Registry = { version: input.version, servers };
  if (input.reviewer !== undefined) out.reviewer = input.reviewer as RegistryReviewer;
  return out;
}

function parseRaw(raw: string, filePath: string): Registry {
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse registry YAML at ${filePath}: ${err instanceof Error ? err.message : err}`,
    );
  }
  // Empty file → treat as an empty registry so `rea init` + no edits still works.
  const normalized =
    parsed === null || parsed === undefined ? { version: '1', servers: [] } : parsed;
  try {
    return stripUndefined(RegistrySchema.parse(normalized));
  } catch (err) {
    throw new Error(
      `Invalid registry schema at ${filePath}: ${err instanceof Error ? err.message : err}`,
    );
  }
}

async function readFromDisk(
  baseDir: string,
  filePath: string,
  currentMtime: number,
): Promise<Registry> {
  const raw = await fsPromises.readFile(filePath, 'utf8');
  const registry = parseRaw(raw, filePath);
  cache.set(baseDir, { registry, cachedAt: Date.now(), mtimeMs: currentMtime });
  return registry;
}

/**
 * Async registry loader with TTL cache and mtime-based invalidation.
 * Mirrors the contract of `loadPolicyAsync` — see its header for the
 * security/concurrency rationale.
 */
export async function loadRegistryAsync(baseDir: string): Promise<Registry> {
  const filePath = registryPathFor(baseDir);
  const ttlMs = Number(process.env.REA_REGISTRY_CACHE_TTL_MS ?? DEFAULT_CACHE_TTL_MS);
  const now = Date.now();

  let currentMtime: number;
  try {
    const stat = await fsPromises.stat(filePath);
    currentMtime = stat.mtimeMs;
  } catch {
    throw new Error(`Registry file not found: ${filePath}`);
  }

  const cached = cache.get(baseDir);
  if (cached !== undefined && cached.mtimeMs === currentMtime && now - cached.cachedAt < ttlMs) {
    return cached.registry;
  }

  const pending = inflight.get(baseDir);
  if (pending) return pending;

  const read = readFromDisk(baseDir, filePath, currentMtime).finally(() => {
    inflight.delete(baseDir);
  });
  inflight.set(baseDir, read);
  return read;
}

/** Synchronous loader — for CLI startup paths. No cache. */
export function loadRegistry(baseDir: string): Registry {
  const filePath = registryPathFor(baseDir);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Registry file not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseRaw(raw, filePath);
}

export function invalidateRegistryCache(baseDir?: string): void {
  if (baseDir === undefined) cache.clear();
  else cache.delete(baseDir);
}

export { RegistrySchema, RegistryServerSchema };
