import crypto from 'node:crypto';
import { resolveCommonRoot } from '../lib/worktree-roots.js';
import fs from 'node:fs';
import path from 'node:path';
import { loadPolicy } from '../policy/loader.js';
import { loadRegistry } from '../registry/loader.js';
import { applyTofuGate, blockedEnabledServers, type BlockedServer } from '../registry/tofu-gate.js';
import { createGateway } from '../gateway/server.js';
import { CodexProbe } from '../gateway/observability/codex-probe.js';
import {
  MetricsRegistry,
  resolveMetricsPort,
  startMetricsServer,
  type MetricsServer,
} from '../gateway/observability/metrics.js';
import { buildRegexRedactor, createLogger, resolveLogLevel } from '../gateway/log.js';
import { SECRET_PATTERNS } from '../gateway/middleware/redact.js';
import { currentSessionId } from '../gateway/session.js';
import {
  HALT_FILE,
  POLICY_FILE,
  REA_DIR,
  REGISTRY_FILE,
  SERVE_PID_FILE,
  SERVE_STATE_FILE,
  err,
  exitWithMissingPolicy,
  log,
  reaPath,
  warn,
} from './utils.js';

/**
 * State-file shape. `session_id` is the ownership key used by
 * `cleanupStateIfOwned` during shutdown — a shutting-down instance
 * that finds a different session_id in the file leaves it alone, so a
 * later `rea serve` that has raced in and rewritten the breadcrumbs
 * is never unexpectedly unlinked.
 */
/**
 * Serve-state file shape. 0.9.0 added the `downstreams` block; older code
 * that reads the state file treats a missing `downstreams` as "no live
 * view available" and falls back to the pre-0.9 fields. `session_id` is
 * the ownership key used by `cleanupStateIfOwned` during shutdown.
 */
interface ServeState {
  session_id: string;
  started_at: string;
  metrics_port: number | null;
  /** 0.9.0 — populated after the gateway starts; absent on this initial write. */
  downstreams?: unknown[];
}

/**
 * Atomic file write: stage to a per-pid temp name, then rename(2). The
 * rename is atomic on POSIX within the same filesystem, so readers never
 * see a half-written buffer. The unique-per-pid temp prefix ensures two
 * overlapping `rea serve` processes don't clobber each other's stage
 * files during the brief window between stage and rename.
 */
function writeFileAtomic(filePath: string, data: string): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmp = path.join(dir, `.${base}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignored */
    }
    throw e;
  }
}

/**
 * Write the `.rea/serve.pid` breadcrumb atomically. `rea status` reads
 * it and independently `kill(pid, 0)`s before trusting liveness. Stamping
 * with `process.pid` is what lets `cleanupPidIfOwned` refuse to unlink a
 * breadcrumb that a newer instance has already claimed.
 */
function writePidfile(baseDir: string): string {
  const reaDir = path.join(baseDir, REA_DIR);
  if (!fs.existsSync(reaDir)) fs.mkdirSync(reaDir, { recursive: true });
  const pidPath = reaPath(baseDir, SERVE_PID_FILE);
  writeFileAtomic(pidPath, String(process.pid));
  return pidPath;
}

function writeStateFile(baseDir: string, state: ServeState): string {
  const p = reaPath(baseDir, SERVE_STATE_FILE);
  writeFileAtomic(p, JSON.stringify(state, null, 2) + '\n');
  return p;
}

/**
 * Remove the pidfile ONLY if it still carries this process's pid. A
 * shutting-down instance that finds a newer pid leaves the breadcrumb
 * intact so the newer instance's `rea status` users still see "running".
 * Any read/parse error is treated as "not mine" — we never unlink a file
 * we cannot prove we own.
 */
function cleanupPidIfOwned(pidPath: string): void {
  try {
    const raw = fs.readFileSync(pidPath, 'utf8').trim();
    const pid = Number.parseInt(raw, 10);
    if (pid === process.pid) {
      try {
        fs.unlinkSync(pidPath);
      } catch {
        /* already gone */
      }
    }
  } catch {
    // Missing, unreadable, mid-rename — nothing to clean up safely.
  }
}

/**
 * Remove the state file ONLY if its `session_id` matches ours. Keyed on
 * session id (not pid) because the state payload already carries the
 * session; reusing that avoids a second cross-file lookup and keeps the
 * ownership signal local to the file being deleted.
 */
function cleanupStateIfOwned(statePath: string, ownSessionId: string): void {
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ServeState>;
    if (parsed.session_id === ownSessionId) {
      try {
        fs.unlinkSync(statePath);
      } catch {
        /* already gone */
      }
    }
  } catch {
    // Missing, unreadable, mid-rename — leave alone.
  }
}

/**
 * `rea serve` — start the MCP gateway.
 *
 * Loads `.rea/policy.yaml` and `.rea/registry.yaml`, builds the middleware
 * chain, spawns downstream children from the registry, and connects an upstream
 * stdio MCP server that clients (Claude Code, Helix, etc.) can talk to.
 *
 * G5 additions:
 *   - Writes a pidfile + session state breadcrumb for `rea status`.
 *   - Boots a loopback `/metrics` HTTP endpoint when `REA_METRICS_PORT` is set.
 *   - Emits structured log records through the gateway logger.
 *
 * Breadcrumb race posture:
 *   - Writes are atomic (`writeFileSync` → `rename(2)`) so readers never see
 *     a half-written file.
 *   - Shutdown cleanup is ownership-aware: we only unlink `serve.pid` if its
 *     pid matches ours, and only unlink `serve.state.json` if its session_id
 *     matches ours. This prevents a second overlapping `rea serve` from
 *     losing its breadcrumbs to the first instance's SIGTERM path.
 *
 * Signals: SIGTERM and SIGINT both trigger a graceful shutdown. We do NOT exit
 * on uncaughtException — that path is owned by `src/cli/index.ts`. If the
 * gateway itself throws during startup we log and exit 1.
 */
export async function runServe(): Promise<void> {
  const baseDir = process.cwd();
  const policyPath = reaPath(baseDir, POLICY_FILE);
  const registryPath = reaPath(baseDir, REGISTRY_FILE);

  let policy;
  try {
    policy = loadPolicy(baseDir);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes('not found')) exitWithMissingPolicy(policyPath);
    err(`Failed to load policy: ${message}`);
    process.exit(1);
  }

  let registry;
  try {
    registry = loadRegistry(baseDir);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes('not found')) {
      err(`Registry file not found: ${registryPath}`);
      console.error('');
      console.error(
        '  Run `rea init` to create an empty registry, then edit it to declare downstream servers.',
      );
      console.error('');
      process.exit(1);
    }
    err(`Failed to load registry: ${message}`);
    process.exit(1);
  }

  // ── Observability setup (G5) ─────────────────────────────────────────────
  const sessionId = currentSessionId();
  // Build the log redactor from both built-in SECRET_PATTERNS and any
  // operator-defined policy.redact.patterns. This is safe because
  // applyRedactor in log.ts hard-caps every string field to
  // MAX_LOG_FIELD_BYTES (4096 bytes) BEFORE running any regex — so
  // attacker-influenced error strings are already bounded when the patterns
  // execute. The earlier exclusion of policy patterns was motivated by the
  // risk of applying operator regexes to unbounded strings; the 4096-byte
  // cap in applyRedactor eliminates that risk. Policy patterns are validated
  // as safe-regex at load time (G3), so catastrophic backtracking is already
  // prevented at the source.
  const policyLogPatterns = (policy.redact?.patterns ?? []).map((p) => ({
    name: p.name,
    pattern: new RegExp(p.regex, p.flags ?? 'g'),
  }));
  const logRedactor = buildRegexRedactor([...SECRET_PATTERNS, ...policyLogPatterns]);
  const logger = createLogger({
    level: resolveLogLevel(process.env['REA_LOG_LEVEL']),
    base: { session_id: sessionId },
    redactField: logRedactor,
  });

  const metricsRegistry = new MetricsRegistry();
  metricsRegistry.markHaltCheck();
  const metricsPort = resolveMetricsPort(process.env['REA_METRICS_PORT'], logger);

  let metricsServer: MetricsServer | undefined;
  if (metricsPort !== null) {
    try {
      metricsServer = await startMetricsServer({
        port: metricsPort,
        registry: metricsRegistry,
        logger,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // We do NOT fail gateway startup because of a metrics-bind failure —
      // observability is best-effort. Log loudly so the operator notices.
      logger.error({
        event: 'metrics.bind_failed',
        message: `failed to start /metrics on port ${metricsPort}: ${message}`,
      });
    }
  }

  // G7: TOFU fingerprint gate. Runs BEFORE we build the downstream pool so
  // drifted servers are filtered out at the edge. First-seen and accepted
  // drift fire LOUD stderr + audit + log; the gateway stays up either way.
  //
  // We pass the FULL declared server list (enabled AND disabled) to the
  // gate so every entry gets a fingerprint baseline on first sight.
  // Disabled-entry escape was a real bypass: an attacker who tampered
  // with a disabled entry got no baseline recorded, so the
  // disabled→enabled transition always looked benign first-seen on the
  // next boot. Fingerprinting is a pure canonicalize+sha256 operation on
  // the registry config (no spawn), so including disabled entries is
  // cheap and safe.
  //
  // The `enabled` filter is applied AFTER the gate: only enabled servers
  // that passed the gate are handed to the downstream pool for spawn.
  //
  // When the registry declares zero servers there is nothing to
  // fingerprint — skip the gate entirely to avoid a redundant disk write
  // on zero-server installs.
  let gatedRegistry = registry;
  let blockedServers: BlockedServer[] = [];
  try {
    if (registry.servers.length > 0) {
      const { accepted, classifications } = await applyTofuGate(baseDir, registry.servers, logger);
      blockedServers = blockedEnabledServers(classifications, registry.servers);
      const acceptedNames = new Set(accepted.map((s) => s.name));
      gatedRegistry = {
        ...registry,
        // Keep only entries that passed the TOFU gate. The `enabled`
        // filter is applied downstream when the pool decides what to
        // spawn — disabled entries that passed the gate stay in the
        // registry so a future enable uses the already-recorded
        // baseline instead of looking like a fresh first-seen.
        servers: registry.servers.filter((s) => acceptedNames.has(s.name)),
      };
    }
  } catch (e) {
    // Fail-closed on TOFU errors (e.g. corrupt fingerprint store). An attacker
    // who can corrupt the store must not be able to downgrade drift detection
    // by forcing the gateway into a "first-run" fallback. Surface the error
    // and exit — operator can delete the store deliberately to re-bootstrap.
    err(`TOFU gate failed: ${e instanceof Error ? e.message : e}`);
    console.error('');
    console.error('  To intentionally re-bootstrap the fingerprint store:');
    console.error('  1. Inspect .rea/fingerprints.json for tampering');
    console.error('  2. If safe, delete it and re-run `rea serve`');
    console.error('');
    process.exit(1);
  }

  // Metadata we'll also stamp into the state file below so `rea status`
  // sees the session-id and start time alongside the new downstream block.
  const startedAt = new Date().toISOString();
  const statePath = reaPath(baseDir, SERVE_STATE_FILE);

  const handle = createGateway({
    baseDir,
    policy,
    registry: gatedRegistry,
    blockedServers,
    logger,
    metrics: metricsRegistry,
    // 0.9.0 — let the gateway own live writes to serve.state.json so
    // circuit-breaker transitions and supervisor events are reflected on
    // disk for `rea status --json`. Legacy shape (session_id, started_at,
    // metrics_port) is preserved for backward compatibility.
    liveStateFilePath: statePath,
    liveStateSessionId: sessionId,
    liveStateStartedAt: startedAt,
    liveStateMetricsPort: metricsServer?.port() ?? null,
    // 0.9.0 pass-7 — reuse the gateway log redactor so downstream error
    // strings are scrubbed for secret-shaped content BEFORE hitting
    // serve.state.json or the operator's terminal via `rea status`.
    // The redactor already incorporates SECRET_PATTERNS plus any
    // operator-defined policy.redact.patterns loaded above.
    liveStateLastErrorRedactor: logRedactor,
  });

  // ── HALT acknowledgement at startup (G5) ─────────────────────────────────
  // 0.54.0: the startup acknowledgement probes both roots (the freeze
  // may have been issued from another worktree). The middleware chain
  // enforces per-invocation regardless.
  const localHaltPath = reaPath(baseDir, HALT_FILE);
  const haltPath = fs.existsSync(localHaltPath)
    ? localHaltPath
    : reaPath(resolveCommonRoot(baseDir, () => {}).commonRoot, HALT_FILE);
  if (fs.existsSync(haltPath)) {
    logger.info({
      event: 'halt.acknowledged_at_startup',
      message:
        'HALT present at startup — every tool call will be denied until `.rea/HALT` is removed',
    });
  }

  // G11.3 — Codex availability probe. Observational only: a failed probe
  // NEVER fail-closes the gateway at startup. When the policy explicitly
  // opts out of Codex (`review.codex_required: false`), skip the probe
  // entirely — there are no Codex calls to observe, so the probe would be
  // noise on stderr.
  const codexRequired = policy.review?.codex_required !== false;
  let codexProbe: CodexProbe | undefined;
  if (codexRequired) {
    codexProbe = new CodexProbe();
    const initialState = await codexProbe.probe();
    if (!initialState.cli_responsive) {
      warn(
        `Codex probe failed — push-gate will use fallback reviewer path if triggered (${initialState.last_error ?? 'no error detail'})`,
      );
    }
    codexProbe.start();
  }

  // ── Pidfile + state (AFTER metrics boot so we persist the real port) ─────
  //
  // 0.9.0: the gateway's LiveStatePublisher owns all writes to
  // serve.state.json, including the boot-time snapshot. Earlier drafts
  // used the legacy `writeStateFile()` here to cover the bootstrap window
  // between now and `handle.start()`'s first flush, but that write
  // bypassed the sidecar-lock protocol and reintroduced the TOCTOU race
  // P2b was designed to close (Codex 0.9.0 pass-3 P1: an overlapping
  // older `rea serve` could clobber this unprotected write and the
  // newer instance would later cleanup its own file during shutdown).
  //
  // Routing the boot write through `handle.livePublisher.flushNow()`
  // means the boot snapshot is guarded by the same lock as every
  // subsequent flush; overlapping gateways serialize cleanly.
  const pidPath = writePidfile(baseDir);
  handle.livePublisher?.flushNow();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    // A second signal (e.g. SIGTERM then SIGINT) must NOT re-enter cleanup —
    // `handle.stop()` is idempotent but `process.exit(0)` racing against
    // still-running unlink calls would be messy. One-shot guard.
    if (shuttingDown) return;
    shuttingDown = true;
    log(`rea serve: received ${signal} — draining and shutting down`);
    codexProbe?.stop();
    try {
      await handle.stop();
    } catch (e) {
      err(`shutdown error: ${e instanceof Error ? e.message : e}`);
    }
    if (metricsServer !== undefined) {
      try {
        await metricsServer.close();
      } catch {
        // Best-effort
      }
    }
    // Remove the breadcrumbs LAST and ONLY if we still own them. Another
    // `rea serve` in the same baseDir may have rewritten them — in that
    // case the newer instance's `rea status` users should keep seeing
    // "running".
    cleanupPidIfOwned(pidPath);
    cleanupStateIfOwned(statePath, sessionId);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  log(
    `rea serve: policy profile=${policy.profile}, autonomy=${policy.autonomy_level}, downstream servers=${registry.servers.filter((s) => s.enabled).length}`,
  );
  try {
    await handle.start();
  } catch (e) {
    err(`gateway start failed: ${e instanceof Error ? e.message : e}`);
    // Clean up breadcrumbs before exit — a failed startup should not leave
    // a stale pidfile claiming we're up. Ownership-aware so we don't nuke
    // a sibling's breadcrumbs that raced in during our failing startup.
    cleanupPidIfOwned(pidPath);
    cleanupStateIfOwned(statePath, sessionId);
    if (metricsServer !== undefined) {
      try {
        await metricsServer.close();
      } catch {
        /* ignored */
      }
    }
    process.exit(1);
  }
}

// Exported for unit testing (the serve entry point itself is process-global).
export const __TEST_INTERNALS = {
  writeFileAtomic,
  writePidfile,
  writeStateFile,
  cleanupPidIfOwned,
  cleanupStateIfOwned,
};
