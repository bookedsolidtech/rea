/**
 * Symlinks under `.claude/skills/`, a directory shared with the operator.
 *
 * init, upgrade, `--dry-run`, `--check` and doctor must all skip the skill
 * files behind a link, say so once per link, and finish everything else. The
 * link's target must stay byte-identical. Every other install directory keeps
 * refusing symlinks outright.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSpineInstalled, collectDriftReport } from './doctor.js';
import { runInit } from './init.js';
import { UnsafeInstallPathError } from './install/fs-safe.js';
import type { InstallManifest } from './install/manifest-schema.js';
import { sha256OfBuffer } from './install/sha.js';
import { findSkillLinks } from './install/skill-links.js';
import { computeUpgradeCheck, renderUpgradeCheck } from './upgrade-check.js';
import { runUpgrade } from './upgrade.js';

const execFileAsync = promisify(execFile);

const HOOK = '.claude/hooks/secret-scanner.sh';
const OLD_HOOK = '#!/bin/sh\n# an older rea release\nexit 0\n';
const GRILL = '.claude/skills/rea-grill/SKILL.md';
const FLAT = '.claude/skills/rea/grill.md';
const MANIFEST = '.rea/install-manifest.json';

let dir: string;
let ext: string;
let prevCwd: string;
let output: string[];
const cleanup: string[] = [];

async function scratch(prefix: string): Promise<string> {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  cleanup.push(d);
  return d;
}

const at = (rel: string): string => path.join(dir, rel);
const readManifest = async (): Promise<InstallManifest> =>
  JSON.parse(await fs.readFile(at(MANIFEST), 'utf8')) as InstallManifest;
const tracked = async (): Promise<string[]> => (await readManifest()).files.map((f) => f.path);
const init = (): Promise<void> => runInit({ yes: true, profile: 'minimal', codex: false });
const warnings = (link: string): string[] =>
  output.filter((l) => l.includes(`${link} is a symbolic link to `));

async function track(rel: string, content: string, source: 'hook' | 'skill'): Promise<void> {
  const m = await readManifest();
  m.files = m.files.filter((f) => f.path !== rel);
  m.files.push({ path: rel, sha256: sha256OfBuffer(content), source });
  await fs.writeFile(at(MANIFEST), JSON.stringify(m, null, 2));
}

/** Every path under the link target, with its content. */
async function snapshot(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of (await fs.readdir(ext, { recursive: true })).sort()) {
    const abs = path.join(ext, rel);
    out[rel] = (await fs.stat(abs)).isFile() ? await fs.readFile(abs, 'utf8') : '<dir>';
  }
  return out;
}

/** Replace `rel` with a symlink to `target`. */
async function link(rel: string, target: string): Promise<void> {
  await fs.rm(at(rel), { recursive: true, force: true });
  await fs.mkdir(path.dirname(at(rel)), { recursive: true });
  await fs.symlink(target, at(rel));
}

beforeEach(async () => {
  prevCwd = process.cwd();
  const home = await scratch('rea-links-home-');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  output = [];
  const capture = (...args: unknown[]): void => void output.push(args.join(' '));
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  dir = await scratch('rea-links-');
  ext = await scratch('rea-links-ext-');
  await execFileAsync('git', ['-C', dir, 'init', '--quiet']);
  process.chdir(dir);
});

afterEach(async () => {
  process.chdir(prevCwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(cleanup.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

interface Shape {
  name: string;
  /** The symlink, and the skill files it hides. */
  link: string;
  hidden: string[];
  plant: () => Promise<void>;
}

const SKILLS = ['code-review', 'grill', 'implement', 'to-spec', 'to-tickets', 'wayfinder'];

const SHAPES: Shape[] = [
  {
    name: 'an empty skill folder',
    link: '.claude/skills/rea-grill',
    hidden: [GRILL],
    plant: () => link('.claude/skills/rea-grill', ext),
  },
  {
    name: 'a skill folder with content of its own',
    link: '.claude/skills/rea-grill',
    hidden: [GRILL],
    plant: async () => {
      await fs.writeFile(path.join(ext, 'SKILL.md'), 'mine\n');
      await link('.claude/skills/rea-grill', ext);
    },
  },
  {
    name: 'the whole skills directory, holding an untouched retired file',
    link: '.claude/skills',
    hidden: [FLAT, '.claude/skills/rea/README.md', ...SKILLS.map((s) => `.claude/skills/rea-${s}/SKILL.md`)],
    plant: async () => {
      await fs.mkdir(path.join(ext, 'rea'));
      await fs.writeFile(path.join(ext, 'rea/grill.md'), 'flat\n');
      await link('.claude/skills', ext);
    },
  },
  {
    name: 'the retired folder',
    link: '.claude/skills/rea',
    hidden: [FLAT, '.claude/skills/rea/README.md'],
    plant: async () => {
      await fs.writeFile(path.join(ext, 'grill.md'), 'flat\n');
      await link('.claude/skills/rea', ext);
    },
  },
  {
    name: 'a single SKILL.md',
    link: GRILL,
    hidden: [GRILL],
    plant: async () => {
      await fs.writeFile(path.join(ext, 'mine.md'), 'mine\n');
      await link(GRILL, path.join(ext, 'mine.md'));
    },
  },
  {
    name: 'a dangling link',
    link: '.claude/skills/rea-grill',
    hidden: [GRILL],
    plant: () => link('.claude/skills/rea-grill', path.join(ext, 'gone')),
  },
];

describe.each(SHAPES)('symlinked skills — $name', (shape) => {
  describe('over an existing install', () => {
    let before: Record<string, string>;

    beforeEach(async () => {
      await init();
      // An older install: one hook to update, one retired flat skill.
      await fs.writeFile(at(HOOK), OLD_HOOK, { mode: 0o755 });
      await track(HOOK, OLD_HOOK, 'hook');
      await track(FLAT, 'flat\n', 'skill');
      await shape.plant();
      before = await snapshot();
      output.length = 0;
    });

    it.each([{}, { yes: true }, { force: true }])(
      'upgrade %o skips the files, warns once and finishes',
      async (options) => {
        await runUpgrade(options);
        expect(warnings(shape.link)).toHaveLength(1);
        for (const f of shape.hidden) expect(warnings(shape.link)[0]).toContain(f);
        expect(await snapshot()).toEqual(before);
        expect((await fs.lstat(at(shape.link))).isSymbolicLink()).toBe(true);
        // The rest of the upgrade happened, and the manifest says so.
        expect(await fs.readFile(at(HOOK), 'utf8')).not.toBe(OLD_HOOK);
        const paths = await tracked();
        for (const f of shape.hidden) expect(paths).not.toContain(f);
        expect(paths).toContain(HOOK);
        expect((await readManifest()).upgraded_at).toBeDefined();
      },
    );

    it('--dry-run and --check report the same skip and write nothing', async () => {
      const manifest = await fs.readFile(at(MANIFEST), 'utf8');
      await runUpgrade({ dryRun: true });
      expect(warnings(shape.link)).toHaveLength(1);

      const plan = await computeUpgradeCheck({ baseDir: dir });
      expect(plan.skipped_links.map((l) => l.path)).toEqual([shape.link]);
      expect([...plan.skipped_links[0]!.files].sort()).toEqual([...shape.hidden].sort());
      for (const f of shape.hidden) expect(plan.files.map((x) => x.path)).not.toContain(f);
      const text = renderUpgradeCheck(plan).split('\n');
      expect(text.filter((l) => l.startsWith(`WARNING: ${shape.link} is a symbolic`))).toHaveLength(1);

      expect(await snapshot()).toEqual(before);
      expect(await fs.readFile(at(MANIFEST), 'utf8')).toBe(manifest);
    });

    it('doctor warns, naming the link', async () => {
      const r = checkSpineInstalled(dir);
      expect(r.status).toBe('warn');
      expect(r.detail).toContain(`${shape.link} is a symbolic link to `);
      expect(r.detail).not.toContain('missing');
      const rows = (await collectDriftReport(dir)).rows;
      expect(rows.filter((x) => x.status === 'symlink').map((x) => x.path)).toEqual([shape.link]);
      for (const f of shape.hidden.filter((h) => h !== shape.link)) {
        expect(rows.map((x) => x.path)).not.toContain(f);
      }
    });
  });

  it.each([false, true])('init (force: %s) skips the files, warns once and finishes', async (force) => {
    await shape.plant();
    const before = await snapshot();
    await runInit({ yes: true, force, profile: 'minimal', codex: false });
    expect(warnings(shape.link)).toHaveLength(1);
    expect(await snapshot()).toEqual(before);
    expect(existsSync(at(HOOK))).toBe(true);
    const paths = await tracked();
    for (const f of shape.hidden) expect(paths).not.toContain(f);
    expect(paths).toContain(HOOK);
  });
});

it('a skill is installed once its link is removed, and content put there instead is kept', async () => {
  await init();
  await link('.claude/skills/rea-grill', ext);
  await link('.claude/skills/rea-implement', ext);
  await runUpgrade({ yes: true });
  await fs.rm(at('.claude/skills/rea-grill'));
  await fs.rm(at('.claude/skills/rea-implement'));
  await fs.mkdir(at('.claude/skills/rea-implement'));
  await fs.writeFile(at('.claude/skills/rea-implement/SKILL.md'), 'mine\n');
  await runUpgrade({});
  expect(await fs.readFile(at(GRILL), 'utf8')).toContain('name: rea-grill');
  await runUpgrade({});
  expect(await fs.readFile(at('.claude/skills/rea-implement/SKILL.md'), 'utf8')).toBe('mine\n');
});

it('a symlinked user skill is never mentioned', async () => {
  await init();
  await link('.claude/skills/mine', ext);
  output.length = 0;
  await runUpgrade({});
  expect(output.join('\n')).not.toContain('skills/mine');
  expect(checkSpineInstalled(dir).status).toBe('pass');
});

describe('symlinks outside .claude/skills/ are still refused', () => {
  const DIRS = ['.claude/hooks', '.claude/commands', '.claude/agents', '.husky'];

  it.each(DIRS)('upgrade: %s', async (rel) => {
    await init();
    await link(rel, ext);
    await expect(runUpgrade({ force: true })).rejects.toBeInstanceOf(UnsafeInstallPathError);
    // No file lands there. (`safeInstallFile` may create an empty `_lib/`.)
    expect(Object.values(await snapshot()).filter((v) => v !== '<dir>')).toEqual([]);
  });

  it.each(DIRS.slice(0, 3))('init: %s', async (rel) => {
    await link(rel, ext);
    await expect(init()).rejects.toThrow(/symlink/);
    expect(await fs.readdir(ext)).toEqual([]);
  });

  it('a manifest that calls a hook a skill does not turn the refusal off', async () => {
    await init();
    const rel = '.claude/hooks/sub/retired.sh';
    await fs.writeFile(path.join(ext, 'retired.sh'), 'x\n');
    await link('.claude/hooks/sub', ext);
    await track(rel, 'x\n', 'skill');
    await expect(runUpgrade({})).rejects.toThrow(/symbolic link/);
    expect(await fs.readdir(ext)).toEqual(['retired.sh']);
  });

  it('findSkillLinks looks only at .claude/skills/', async () => {
    await link('.claude/hooks', ext);
    expect(findSkillLinks(dir, [HOOK, '.husky/pre-push', GRILL])).toEqual([]);
  });
});
