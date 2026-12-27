/**
 * `rea upgrade` must never overwrite a file whose bytes rea did not write,
 * however many times it runs, while files rea wrote keep auto-updating.
 *
 * The bug: keeping a locally modified file also recorded that file's own SHA as
 * the installed baseline, so the NEXT upgrade read it as untouched and replaced
 * it. Every test here therefore runs at least two upgrades.
 *
 * Also covers upgrades and inits in a folder that is not a git repo, which used
 * to create a fake `.git/hooks/`.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectDriftReport } from './doctor.js';
import { runInit } from './init.js';
import { enumerateCanonicalFiles } from './install/canonical.js';
import type { InstallManifest } from './install/manifest-schema.js';
import { fallbackHookContent } from './install/pre-push.js';
import { sha256OfBuffer } from './install/sha.js';
import { computeUpgradeCheck, renderUpgradeCheck } from './upgrade-check.js';
import { runUpgrade } from './upgrade.js';
import { PKG_ROOT } from './utils.js';

// Lets one test make an installer write a body that differs from the packaged
// copy. Every other test runs the real installer unchanged.
const preCommit = vi.hoisted(() => ({ suffix: '' }));
vi.mock('./install/pre-commit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./install/pre-commit.js')>();
  const { appendFile } = await import('node:fs/promises');
  return {
    ...actual,
    installPreCommitHook: async (
      options: Parameters<typeof actual.installPreCommitHook>[0],
    ): ReturnType<typeof actual.installPreCommitHook> => {
      const result = await actual.installPreCommitHook(options);
      if (preCommit.suffix !== '' && result.written !== undefined) {
        await appendFile(result.written, preCommit.suffix);
      }
      return result;
    },
  };
});

const execFileAsync = promisify(execFile);

const HOOK = '.claude/hooks/secret-scanner.sh';
const HUSKY = '.husky/pre-push';
const EDITED = '#!/bin/sh\n# my own version\nexit 0\n';

let dir: string;
let prevCwd: string;
let output: string[];
const cleanup: string[] = [];

async function scratch(prefix: string): Promise<string> {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  cleanup.push(d);
  return d;
}

const git = (...args: string[]): Promise<unknown> => execFileAsync('git', ['-C', dir, ...args]);
const at = (rel: string): string => path.join(dir, rel);
const read = (rel: string): Promise<string> => fs.readFile(at(rel), 'utf8');
const canonical = async (rel: string): Promise<string> => {
  const entry = (await enumerateCanonicalFiles()).find((f) => f.destRelPath === rel);
  return fs.readFile(entry!.sourceAbsPath, 'utf8');
};

async function write(rel: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(at(rel)), { recursive: true });
  await fs.writeFile(at(rel), content, { mode: 0o755 });
}

const MANIFEST = '.rea/install-manifest.json';
const readManifest = async (): Promise<InstallManifest> =>
  JSON.parse(await read(MANIFEST)) as InstallManifest;
async function editManifest(fn: (m: InstallManifest) => void): Promise<void> {
  const m = await readManifest();
  fn(m);
  await fs.writeFile(at(MANIFEST), JSON.stringify(m, null, 2));
}
const recordedSha = async (rel: string): Promise<string | undefined> =>
  (await readManifest()).files.find((e) => e.path === rel)?.sha256;

const init = (): Promise<void> => runInit({ yes: true, profile: 'minimal', codex: false });

async function upgradeOutput(options: Parameters<typeof runUpgrade>[0]): Promise<string> {
  output.length = 0;
  await runUpgrade(options);
  return output.join('\n');
}

beforeEach(async () => {
  prevCwd = process.cwd();
  const home = await scratch('rea-edits-home-');
  // Both init and upgrade register the project under the home directory.
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  output = [];
  const capture = (...args: unknown[]): void => void output.push(args.join(' '));
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  dir = await scratch('rea-edits-');
  process.chdir(dir);
});

afterEach(async () => {
  preCommit.suffix = '';
  process.chdir(prevCwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(cleanup.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('rea upgrade — local edits survive every later upgrade', () => {
  beforeEach(async () => {
    await git('init', '--quiet');
  });

  async function upgradeAndExpectKept(times = 3): Promise<void> {
    for (let i = 0; i < times; i += 1) {
      await runUpgrade({ yes: true });
      expect(await read(HOOK), `hook after upgrade ${i + 1}`).toBe(EDITED);
      expect(await read(HUSKY), `husky hook after upgrade ${i + 1}`).toBe(EDITED);
      expect(await recordedSha(HOOK)).not.toBe(sha256OfBuffer(EDITED));
      expect(await recordedSha(HUSKY)).not.toBe(sha256OfBuffer(EDITED));
    }
  }

  it('with a prior manifest entry', async () => {
    await init();
    await write(HOOK, EDITED);
    await write(HUSKY, EDITED);
    await upgradeAndExpectKept();
  });

  it('without a manifest entry for the file', async () => {
    await init();
    await write(HOOK, EDITED);
    await write(HUSKY, EDITED);
    await editManifest((m) => {
      m.files = m.files.filter((e) => e.path !== HOOK && e.path !== HUSKY);
    });
    await upgradeAndExpectKept();
  });

  it('with no manifest at all', async () => {
    await init();
    await write(HOOK, EDITED);
    await write(HUSKY, EDITED);
    await fs.rm(at(MANIFEST));
    await upgradeAndExpectKept();
  });

  it('after init over a pre-existing customised file', async () => {
    await write(HOOK, EDITED);
    await write(HUSKY, EDITED);
    await init();
    await upgradeAndExpectKept();
  });

  it('after a second init over an edited install', async () => {
    await init();
    await write(HOOK, EDITED);
    await write(HUSKY, EDITED);
    await init();
    await upgradeAndExpectKept();
  });

  it('when an edited husky hook still carries the rea markers', async () => {
    await git('config', 'core.hooksPath', '.husky');
    await init();
    await runUpgrade({ yes: true });
    const hooks = ['.husky/pre-commit', '.husky/prepare-commit-msg'];
    for (const h of hooks) await write(h, `${await read(h)}\n# my addition\n`);
    const edited = await Promise.all(hooks.map(read));
    await runUpgrade({ yes: true });
    await runUpgrade({ yes: true });
    expect(await Promise.all(hooks.map(read))).toEqual(edited);
  });

  it('when an edited fallback pre-push sits at the active husky path', async () => {
    await git('config', 'core.hooksPath', '.husky');
    await init();
    const edited = `${fallbackHookContent()}\n# my addition\n`;
    await write(HUSKY, edited);
    await runUpgrade({ yes: true });
    expect(await read(HUSKY)).toBe(edited);
  });

  it('when core.hooksPath reaches .husky through an absolute symlinked path', async () => {
    const alias = path.join(await scratch('rea-edits-alias-'), 'repo');
    await fs.symlink(dir, alias);
    await git('config', 'core.hooksPath', path.join(alias, '.husky'));
    await init();
    const edited = `${await read('.husky/pre-commit')}\n# my addition\n`;
    await write('.husky/pre-commit', edited);
    await runUpgrade({ yes: true });
    expect(await read('.husky/pre-commit')).toBe(edited);
  });
});

describe('rea upgrade — files rea wrote keep auto-updating', () => {
  const OLD = '#!/bin/sh\n# an older rea release\nexit 0\n';

  beforeEach(async () => {
    await git('init', '--quiet');
    await init();
    // An older rea release installed OLD, and nobody touched it since.
    await write(HOOK, OLD);
    await editManifest((m) => {
      for (const e of m.files) if (e.path === HOOK) e.sha256 = sha256OfBuffer(OLD);
    });
  });

  it('updates an untouched older file', async () => {
    await runUpgrade({ yes: true });
    expect(await read(HOOK)).toBe(await canonical(HOOK));
  });

  it('still updates it when init ran in between and skipped the file', async () => {
    await init();
    expect(await read(HOOK)).toBe(OLD);
    await runUpgrade({ yes: true });
    expect(await read(HOOK)).toBe(await canonical(HOOK));
  });

  it('keeps an edit on top of the older file, then resumes once the edit is undone', async () => {
    await write(HOOK, EDITED);
    await runUpgrade({ yes: true });
    await runUpgrade({ yes: true });
    expect(await read(HOOK)).toBe(EDITED);
    await write(HOOK, OLD);
    await runUpgrade({ yes: true });
    expect(await read(HOOK)).toBe(await canonical(HOOK));
  });

  it('treats a file edited back to the shipped version as clean', async () => {
    await write(HOOK, await canonical(HOOK));
    const out = await upgradeOutput({ yes: true });
    expect(out).not.toContain(`DRIFT: ${HOOK}`);
    expect(await recordedSha(HOOK)).toBe(sha256OfBuffer(await canonical(HOOK)));
  });

  it('--force replaces a kept file, and --force --dry-run says so without writing', async () => {
    await write(HOOK, EDITED);
    await runUpgrade({ yes: true });
    const preview = await upgradeOutput({ force: true, dryRun: true });
    expect(preview).toContain(`${HOOK} (overwrite)`);
    expect(await read(HOOK)).toBe(EDITED);
    await runUpgrade({ force: true });
    expect(await read(HOOK)).toBe(await canonical(HOOK));
  });
});

describe('hooks the installers generate at .husky/ (core.hooksPath=.husky)', () => {
  const HOOKS = ['pre-push', 'commit-msg', 'pre-commit', 'prepare-commit-msg'].map(
    (n) => `.husky/${n}`,
  );

  /** Every hook rea wrote is recorded with its on-disk bytes, so none reads as edited. */
  async function expectUntouched(): Promise<void> {
    for (const h of HOOKS) expect(await recordedSha(h), h).toBe(sha256OfBuffer(await read(h)));
    expect((await computeUpgradeCheck({ baseDir: dir })).counts.kept).toBe(0);
  }

  beforeEach(async () => {
    await git('init', '--quiet');
    await git('config', 'core.hooksPath', '.husky');
  });

  it('init then upgrade refreshes the untouched pre-push', async () => {
    await init();
    // The generated body is not the packaged copy; that is what went wrong.
    expect(await read(HUSKY)).toBe(fallbackHookContent());
    expect(await read(HUSKY)).not.toBe(await canonical(HUSKY));
    const out = await upgradeOutput({ yes: true });
    expect(out).not.toContain(`DRIFT: ${HUSKY}`);
    expect(await read(HUSKY)).toBe(await canonical(HUSKY));
    await expectUntouched();
  });

  it('a second init over untouched hooks changes nothing, and upgrade still refreshes', async () => {
    await init();
    const first = await read(MANIFEST);
    await init();
    expect(await read(MANIFEST)).toBe(first);
    await expectUntouched();
    await runUpgrade({ yes: true });
    expect(await read(HUSKY)).toBe(await canonical(HUSKY));
  });

  it('init over an older generated pre-push records the body it writes', async () => {
    await init();
    const older = `${fallbackHookContent()}# older release\n`;
    await write(HUSKY, older);
    await editManifest((m) => {
      for (const e of m.files) if (e.path === HUSKY) e.sha256 = sha256OfBuffer(older);
    });
    await init();
    expect(await read(HUSKY)).toBe(fallbackHookContent());
    await expectUntouched();
  });

  it.each(['upgrade', 'init, then upgrade'])(
    'the older packaged pre-push without a manifest is refreshed by %s',
    async (steps) => {
      await init();
      const older = await fs.readFile(path.join(PKG_ROOT, HUSKY), 'utf8');
      expect(older).not.toBe(await canonical(HUSKY));
      await write(HUSKY, older);
      await fs.rm(at(MANIFEST));
      if (steps !== 'upgrade') await init();
      await runUpgrade({ yes: true });
      expect(await read(HUSKY)).toBe(await canonical(HUSKY));
    },
  );

  it('the older packaged pre-push, put back over a newer one, is kept', async () => {
    await init();
    await runUpgrade({ yes: true });
    const newer = await canonical(HUSKY);
    await write(HUSKY, newer);
    await editManifest((m) => {
      for (const e of m.files) if (e.path === HUSKY) e.sha256 = sha256OfBuffer(newer);
    });
    const older = await fs.readFile(path.join(PKG_ROOT, HUSKY), 'utf8');
    await write(HUSKY, older);
    for (let i = 0; i < 2; i += 1) {
      await runUpgrade({ yes: true });
      expect(await read(HUSKY)).toBe(older);
      expect(await recordedSha(HUSKY)).not.toBe(sha256OfBuffer(older));
    }
  });

  it.each(['with the rea markers', 'without them'])(
    'an edited pre-push %s is kept by every later upgrade',
    async (shape) => {
      await init();
      const edited =
        shape === 'without them' ? EDITED : `${fallbackHookContent()}\n# my addition\n`;
      await write(HUSKY, edited);
      for (let i = 0; i < 3; i += 1) {
        await runUpgrade({ yes: true });
        expect(await read(HUSKY)).toBe(edited);
        expect(await recordedSha(HUSKY)).not.toBe(sha256OfBuffer(edited));
      }
    },
  );

  it('a second init never records the bytes of a pre-push it skipped', async () => {
    await init();
    await write(HUSKY, EDITED);
    await init();
    expect(await recordedSha(HUSKY)).not.toBe(sha256OfBuffer(EDITED));
    await runUpgrade({ yes: true });
    await runUpgrade({ yes: true });
    expect(await read(HUSKY)).toBe(EDITED);
  });

  it('records a hook reached through a symlinked core.hooksPath', async () => {
    const alias = path.join(await scratch('rea-edits-alias-'), 'repo');
    await fs.symlink(dir, alias);
    await git('config', 'core.hooksPath', path.join(alias, '.husky'));
    await init();
    await expectUntouched();
  });

  it('upgrade records the bodies its installers write', async () => {
    await init();
    for (const h of HOOKS) await fs.rm(at(h));
    preCommit.suffix = '# written by the installer only\n';
    await runUpgrade({ yes: true });
    const body = await read('.husky/pre-commit');
    expect(body.endsWith(preCommit.suffix)).toBe(true);
    expect(body).not.toBe(await canonical('.husky/pre-commit'));
    await expectUntouched();
  });
});

describe('kept files are reported as kept', () => {
  beforeEach(async () => {
    await git('init', '--quiet');
    await init();
    await write(HOOK, EDITED);
    // The report has to stay right AFTER an upgrade has kept the file.
    await runUpgrade({ yes: true });
  });

  it('by rea upgrade --check', async () => {
    const plan = await computeUpgradeCheck({ baseDir: dir });
    const row = plan.files.find((f) => f.path === HOOK);
    expect(row).toMatchObject({ action: 'modified', kept: true });
    expect(row?.note).toMatch(/keeps your version/);
    expect(plan.counts.kept).toBe(1);
    expect(renderUpgradeCheck(plan)).toContain(`${HOOK} — modified (kept — locally modified)`);
  });

  it('by rea upgrade --dry-run', async () => {
    const out = await upgradeOutput({ yes: true, dryRun: true });
    expect(out).toContain(`${HOOK} (kept; local modifications preserved)`);
    expect(out).toContain('1 file(s) kept');
  });

  it('by rea doctor --drift', async () => {
    const row = (await collectDriftReport(dir)).rows.find((r) => r.path === HOOK);
    expect(row?.status).toBe('drifted-from-manifest');
    expect(row?.detail).toMatch(/`rea upgrade` keeps it/);
  });
});

describe('previews of files rea no longer ships', () => {
  const CLEAN = '.claude/hooks/retired-clean.sh';
  const CHANGED = '.claude/hooks/retired-changed.sh';

  beforeEach(async () => {
    await git('init', '--quiet');
    await init();
    await write(CLEAN, 'shipped\n');
    await write(CHANGED, EDITED);
    await editManifest((m) => {
      for (const p of [CLEAN, CHANGED]) {
        m.files.push({ path: p, sha256: sha256OfBuffer('shipped\n'), source: 'hook' });
      }
    });
  });

  it('--dry-run makes the same decision as a real run, and deletes nothing', async () => {
    const plain = await upgradeOutput({ dryRun: true });
    expect(plain).toContain(`- ${CLEAN} (would delete; retired by rea)`);
    expect(plain).toContain(`· ${CHANGED} (kept;`);
    const yes = await upgradeOutput({ dryRun: true, yes: true });
    expect(yes).toContain(`· ${CLEAN} (kept;`);
    const force = await upgradeOutput({ dryRun: true, force: true });
    expect(force).toContain(`- ${CHANGED} (would delete; retired by rea)`);
    expect(existsSync(at(CLEAN))).toBe(true);
    expect(existsSync(at(CHANGED))).toBe(true);

    const real = await upgradeOutput({});
    expect(real).toContain(`- ${CLEAN} (deleted; retired by rea)`);
    expect(existsSync(at(CLEAN))).toBe(false);
    expect(await read(CHANGED)).toBe(EDITED);
  });

  it('--check marks only the edited one as kept, and does not count it as a change', async () => {
    const plan = await computeUpgradeCheck({ baseDir: dir });
    const row = (p: string) => plan.files.find((f) => f.path === p);
    expect(row(CLEAN)?.action).toBe('removed_upstream');
    expect(row(CLEAN)?.kept).toBeUndefined();
    expect(row(CHANGED)).toMatchObject({ action: 'removed_upstream', kept: true });
    expect(plan.counts.kept).toBe(1);
    const { created, modified, removed_upstream: removed } = plan.counts;
    expect(removed).toBe(2);
    expect(renderUpgradeCheck(plan)).toContain(
      `Summary — ${created + modified + removed - 1} planned change(s):`,
    );
  });
});

it('init twice over a customised file writes a byte-identical manifest', async () => {
  await git('init', '--quiet');
  await write(HOOK, EDITED);
  await init();
  const first = await read(MANIFEST);
  await init();
  expect(await read(MANIFEST)).toBe(first);
});

describe('outside a git repo', () => {
  it('init and upgrade create no .git and say why', async () => {
    await init();
    expect(existsSync(at('.git'))).toBe(false);
    const out = await upgradeOutput({ yes: true });
    expect(existsSync(at('.git'))).toBe(false);
    expect(out).toContain('git hooks not installed: .git/ not found at');
  });

  it('a fake .git is named and left exactly as it was', async () => {
    await write('.git/hooks/pre-push', EDITED);
    await init();
    const out = await upgradeOutput({ yes: true });
    expect(out).toContain(`${at('.git')} exists but is not a git repo`);
    expect(await fs.readdir(at('.git'))).toEqual(['hooks']);
    expect(await fs.readdir(at('.git/hooks'))).toEqual(['pre-push']);
    expect(await read('.git/hooks/pre-push')).toBe(EDITED);
  });

  it.each(['no .git', 'a fake .git'])(
    'a folder with %s inside another repo leaves the parent repo alone',
    async (shape) => {
      await git('init', '--quiet');
      const parentGit = at('.git');
      const before = (await fs.readdir(parentGit, { recursive: true })).sort();
      dir = path.join(dir, 'nested');
      await fs.mkdir(dir);
      if (shape === 'a fake .git') await fs.mkdir(at('.git/hooks'), { recursive: true });
      process.chdir(dir);
      await init();
      await runUpgrade({ yes: true });
      expect((await fs.readdir(parentGit, { recursive: true })).sort()).toEqual(before);
    },
  );
});

describe('git hook installs in every real repo topology', () => {
  const HOOK_NAMES = ['commit-msg', 'pre-commit', 'pre-push', 'prepare-commit-msg'];

  async function hooksDir(): Promise<string> {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: dir,
    });
    return path.resolve(dir, stdout.trim());
  }

  async function seedCommit(): Promise<void> {
    await git(
      '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false',
      'commit', '--quiet', '--allow-empty', '-m', 'seed',
    );
  }

  it.each(['plain', 'separate-git-dir', 'linked worktree', 'submodule', 'core.hooksPath'])(
    '%s',
    async (topology) => {
      if (topology === 'separate-git-dir') {
        await git('init', '--quiet', '--separate-git-dir', await scratch('rea-edits-gitdir-'));
      } else {
        await git('init', '--quiet');
      }
      if (topology === 'linked worktree') {
        await seedCommit();
        const linked = path.join(await scratch('rea-edits-wt-'), 'wt');
        await git('worktree', 'add', '--quiet', linked);
        dir = linked;
      } else if (topology === 'submodule') {
        await seedCommit();
        const source = dir;
        dir = await scratch('rea-edits-super-');
        await git('init', '--quiet');
        await git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', source, 'sub');
        dir = at('sub');
      } else if (topology === 'core.hooksPath') {
        await git('config', 'core.hooksPath', 'my-hooks');
      }
      process.chdir(dir);

      await init();
      const installed = await hooksDir();
      expect(await fs.readdir(installed)).toEqual(expect.arrayContaining(HOOK_NAMES));

      await fs.rm(path.join(installed, 'pre-push'));
      await fs.rm(path.join(installed, 'pre-commit'));
      await runUpgrade({ yes: true });
      expect(await fs.readdir(installed)).toEqual(expect.arrayContaining(HOOK_NAMES));
    },
  );

  it('--dry-run lists the git hook files a real run writes, and writes none', async () => {
    await git('init', '--quiet');
    await init();
    const names = ['pre-commit', 'pre-push', 'prepare-commit-msg'];
    for (const n of names) await fs.rm(at(`.git/hooks/${n}`));

    const out = await upgradeOutput({ yes: true, dryRun: true });
    for (const n of names) {
      expect(out).toContain(`+ .git/hooks/${n} (would install`);
      expect(existsSync(at(`.git/hooks/${n}`))).toBe(false);
    }

    await runUpgrade({ yes: true });
    for (const n of names) expect(existsSync(at(`.git/hooks/${n}`))).toBe(true);
  });
});
