/**
 * BUG-010 — `rea upgrade` `.gitignore` backfill.
 *
 * Verifies the upgrade path surface for the 0.5.0 fix. The scenario the user
 * is actually hitting:
 *
 *   1. Ran `rea init` on 0.3.x / 0.4.0 (which never scaffolded `.gitignore`).
 *   2. Started `rea serve` — G7 wrote `.rea/fingerprints.json`.
 *   3. `git status` now lists `fingerprints.json` as untracked.
 *   4. Runs `rea upgrade` to pick up 0.5.0 — upgrade MUST backfill the
 *      managed `.gitignore` block so the untracked-file noise disappears.
 *
 * We simulate the "no managed block yet" starting state by writing a
 * `.gitignore` with only operator content before calling `runUpgrade`.
 *
 * Build gate: this test imports `runUpgrade` which calls
 * `enumerateCanonicalFiles()` against the built artifacts under
 * `hooks/`, `agents/`, `commands/`, `.husky/`. Those are source files
 * (not `dist/`), so the test runs in source mode without a prior build.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runInit } from './init.js';
import { runUpgrade } from './upgrade.js';

const execFileAsync = promisify(execFile);

async function makeScratch(): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rea-upgrade-gi-')));
}

describe('rea upgrade — BUG-010 gitignore backfill', () => {
  let prevCwd: string;
  const cleanup: string[] = [];

  beforeEach(() => {
    prevCwd = process.cwd();
  });

  afterEach(async () => {
    process.chdir(prevCwd);
    await Promise.all(cleanup.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
  });

  it('leaves the manifest byte-identical when an upgrade changes nothing (booked#66)', async () => {
    const dir = await makeScratch();
    cleanup.push(dir);
    await execFileAsync('git', ['-C', dir, 'init', '--quiet']);
    process.chdir(dir);
    await runInit({ yes: true, profile: 'minimal', codex: false });
    const manifest = path.join(dir, '.rea', 'install-manifest.json');

    await runUpgrade({ yes: true });
    const first = await fs.readFile(manifest, 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runUpgrade({ yes: true });
    expect(await fs.readFile(manifest, 'utf8')).toBe(first);

    // Restoring an edited file is a real upgrade, though every recorded SHA stays.
    const hook = path.join(dir, '.claude', 'hooks', 'dangerous-bash-interceptor.sh');
    await fs.appendFile(hook, '# edited\n');
    await runUpgrade({ yes: true, force: true });
    expect(await fs.readFile(hook, 'utf8')).not.toContain('# edited');
    expect(await fs.readFile(manifest, 'utf8')).not.toBe(first);

    // So is restoring the managed fragment of CLAUDE.md.
    const beforeMd = await fs.readFile(manifest, 'utf8');
    const md = path.join(dir, 'CLAUDE.md');
    const original = await fs.readFile(md, 'utf8');
    const edited = original.replace('**Policy**', '**Edited**');
    expect(edited).not.toBe(original);
    await fs.writeFile(md, edited);
    await runUpgrade({ yes: true });
    expect(await fs.readFile(md, 'utf8')).toBe(original);
    expect(await fs.readFile(manifest, 'utf8')).not.toBe(beforeMd);

    // So is a new version.
    const stale = JSON.parse(first) as Record<string, unknown>;
    stale['version'] = '0.0.1';
    stale['upgraded_at'] = '2020-01-01T00:00:00.000Z';
    await fs.writeFile(manifest, JSON.stringify(stale, null, 2) + '\n');
    await runUpgrade({ yes: true });
    const after = JSON.parse(await fs.readFile(manifest, 'utf8')) as Record<string, unknown>;
    expect(after['version']).not.toBe('0.0.1');
    expect(after['upgraded_at']).not.toBe('2020-01-01T00:00:00.000Z');
  });

  it('backfills .gitignore managed block on upgrade when consumer has no block', async () => {
    const dir = await makeScratch();
    cleanup.push(dir);
    await execFileAsync('git', ['-C', dir, 'init', '--quiet']);
    await execFileAsync('git', ['-C', dir, 'config', 'user.email', 't@example.com']);
    await execFileAsync('git', ['-C', dir, 'config', 'user.name', 't']);
    process.chdir(dir);

    await runInit({ yes: true, profile: 'minimal', codex: false });

    // Simulate the 0.4.0 state: strip the managed block that init just
    // wrote, leaving only consumer content. This is what every existing
    // 0.3.x/0.4.0 consumer's .gitignore looks like today.
    await fs.writeFile(path.join(dir, '.gitignore'), 'node_modules\ndist\n', 'utf8');

    await runUpgrade({ yes: true });

    const gi = await fs.readFile(path.join(dir, '.gitignore'), 'utf8');
    expect(gi).toContain('node_modules');
    expect(gi).toContain('dist');
    expect(gi).toContain('# === rea managed');
    expect(gi).toContain('.rea/fingerprints.json');
    expect(gi).toContain('.rea/last-review.json');
    expect(gi).toContain('.rea/audit.jsonl');
  });

  it('upgrade is a no-op on .gitignore when managed block is already complete', async () => {
    const dir = await makeScratch();
    cleanup.push(dir);
    await execFileAsync('git', ['-C', dir, 'init', '--quiet']);
    await execFileAsync('git', ['-C', dir, 'config', 'user.email', 't@example.com']);
    await execFileAsync('git', ['-C', dir, 'config', 'user.name', 't']);
    process.chdir(dir);

    await runInit({ yes: true, profile: 'minimal', codex: false });
    const first = await fs.readFile(path.join(dir, '.gitignore'), 'utf8');

    await runUpgrade({ yes: true });
    const second = await fs.readFile(path.join(dir, '.gitignore'), 'utf8');

    expect(second).toBe(first);
  });

  it('upgrade --dry-run does not touch .gitignore', async () => {
    const dir = await makeScratch();
    cleanup.push(dir);
    await execFileAsync('git', ['-C', dir, 'init', '--quiet']);
    await execFileAsync('git', ['-C', dir, 'config', 'user.email', 't@example.com']);
    await execFileAsync('git', ['-C', dir, 'config', 'user.name', 't']);
    process.chdir(dir);

    await runInit({ yes: true, profile: 'minimal', codex: false });
    // Simulate pre-0.5.0 state (no managed block).
    await fs.writeFile(path.join(dir, '.gitignore'), 'node_modules\n', 'utf8');

    await runUpgrade({ yes: true, dryRun: true });

    const gi = await fs.readFile(path.join(dir, '.gitignore'), 'utf8');
    expect(gi).toBe('node_modules\n');
    expect(gi).not.toContain('# === rea managed');
  });
});
