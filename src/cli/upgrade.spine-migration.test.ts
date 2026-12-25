/**
 * Migration from the flat spine layout (`.claude/skills/rea/<skill>.md`) to
 * the loadable one (`.claude/skills/rea-<skill>/SKILL.md`).
 *
 * The flat files are ordinary "removed-upstream" manifest entries, so they
 * follow `rea upgrade`'s existing decision matrix. No special case exists.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSpineInstalled, collectDriftReport } from './doctor.js';
import { runInit } from './init.js';
import { runUpgrade } from './upgrade.js';
import { sha256OfBuffer } from './install/sha.js';

const execFileAsync = promisify(execFile);

const OLD_FLAT = ['code-review', 'grill', 'implement', 'to-spec', 'to-tickets', 'wayfinder'];
const flatRel = (skill: string): string => `.claude/skills/rea/${skill}.md`;
const newRel = (skill: string): string => `.claude/skills/rea-${skill}/SKILL.md`;
const oldBody = (skill: string): string => `---\nname: ${skill}\n---\n\nold ${skill}\n`;
const EDITED = `${oldBody('grill')}\nmy local edit\n`;

interface ManifestShape {
  files: Array<{ path: string; sha256: string; source: string }>;
}

describe('spine migration — flat layout to loadable skills', () => {
  let prevCwd: string;
  let dir: string;
  let home: string;

  const abs = (rel: string): string => path.join(dir, rel);
  const exists = (rel: string): boolean => fsSync.existsSync(abs(rel));
  const manifestPath = (): string => abs('.rea/install-manifest.json');
  const readManifest = async (): Promise<ManifestShape> =>
    JSON.parse(await fs.readFile(manifestPath(), 'utf8')) as ManifestShape;

  /** Rewind a fresh install to the flat layout; `grill.md` is locally edited. */
  beforeEach(async () => {
    prevCwd = process.cwd();
    // init and upgrade record the project in `~/.rea/registry.json`.
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'rea-spine-home-'));
    vi.stubEnv('HOME', home);
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rea-spine-mig-')));
    await execFileAsync('git', ['-C', dir, 'init', '--quiet']);
    await fs.writeFile(
      abs('package.json'),
      JSON.stringify({ name: 'consumer', version: '0.0.0', private: true }, null, 2) + '\n',
      'utf8',
    );
    process.chdir(dir);
    await runInit({ yes: true, profile: 'minimal', codex: false });

    const manifest = await readManifest();
    manifest.files = manifest.files.filter(
      (f) => f.source !== 'skill' || f.path === '.claude/skills/rea/README.md',
    );
    await fs.mkdir(abs('.claude/skills/rea'), { recursive: true });
    for (const skill of OLD_FLAT) {
      await fs.rm(abs(`.claude/skills/rea-${skill}`), { recursive: true, force: true });
      await fs.writeFile(abs(flatRel(skill)), oldBody(skill), 'utf8');
      manifest.files.push({
        path: flatRel(skill),
        sha256: sha256OfBuffer(oldBody(skill)),
        source: 'skill',
      });
    }
    await fs.writeFile(abs(flatRel('grill')), EDITED, 'utf8');
    await fs.writeFile(manifestPath(), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    // A user skill that shares the directory. rea must never mention it.
    await fs.mkdir(abs('.claude/skills/mine'), { recursive: true });
    await fs.writeFile(abs('.claude/skills/mine/SKILL.md'), 'mine\n', 'utf8');
  });

  afterEach(async () => {
    process.chdir(prevCwd);
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });

  it('doctor names the skills an old install cannot load', () => {
    const r = checkSpineInstalled(dir);
    expect(r.status).toBe('warn');
    for (const skill of OLD_FLAT) expect(r.detail).toContain(`rea-${skill}/SKILL.md`);
  });

  it('default upgrade installs the new skills, removes unmodified flat files, keeps the edited one', async () => {
    await runUpgrade({});
    for (const skill of OLD_FLAT) expect(exists(newRel(skill)), skill).toBe(true);
    for (const skill of OLD_FLAT.filter((s) => s !== 'grill')) {
      expect(exists(flatRel(skill)), skill).toBe(false);
    }
    expect(await fs.readFile(abs(flatRel('grill')), 'utf8')).toBe(EDITED);
    expect(exists('.claude/skills/rea/README.md')).toBe(true);

    const r = checkSpineInstalled(dir);
    expect(r.status).toBe('pass');
    expect(r.detail).toContain('.claude/skills/rea/grill.md');
  });

  it('--yes installs the new skills but, by its existing contract, deletes nothing', async () => {
    await runUpgrade({ yes: true });
    for (const skill of OLD_FLAT) {
      expect(exists(newRel(skill)), skill).toBe(true);
      expect(exists(flatRel(skill)), skill).toBe(true);
    }
    // Still tracked, so a later plain `rea upgrade` can retire them.
    const tracked = (await readManifest()).files.map((f) => f.path);
    expect(tracked).toContain(flatRel('implement'));
  });

  it('`rea init` over an old install adds the new skills; doctor names the leftovers', async () => {
    await runInit({ yes: true, profile: 'minimal', codex: false });
    for (const skill of OLD_FLAT) expect(exists(newRel(skill)), skill).toBe(true);
    expect(await fs.readFile(abs(flatRel('grill')), 'utf8')).toBe(EDITED);
    const r = checkSpineInstalled(dir);
    for (const skill of OLD_FLAT) expect(r.detail).toContain(flatRel(skill));
  });

  it('never reports or removes a user skill', async () => {
    await runUpgrade({ force: true });
    expect(await fs.readFile(abs('.claude/skills/mine/SKILL.md'), 'utf8')).toBe('mine\n');
    const rows = (await collectDriftReport(dir)).rows.map((row) => row.path);
    expect(rows.filter((p) => p.includes('skills/mine'))).toEqual([]);
    expect(checkSpineInstalled(dir).detail).not.toContain('mine');
  });
});
