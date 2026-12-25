/**
 * Process-spine skills must install where Claude Code loads them.
 *
 * A project skill loads only from `.claude/skills/<name>/SKILL.md`. The spine
 * previously shipped as flat `.claude/skills/rea/<skill>.md` files, none of
 * which load. These tests pin the loadable layout, the ownership boundary in
 * the shared `.claude/skills/` directory, and the frontmatter tool grants.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { PKG_ROOT } from '../utils.js';
import { enumerateCanonicalFiles } from './canonical.js';
import { copyArtifacts } from './copy.js';

const SKILLS = [
  'rea-code-review',
  'rea-grill',
  'rea-implement',
  'rea-to-spec',
  'rea-to-tickets',
  'rea-wayfinder',
] as const;

const EXPECTED_PATHS = [
  '.claude/skills/rea/README.md',
  ...SKILLS.map((s) => `.claude/skills/${s}/SKILL.md`),
].sort();

/**
 * `allowed-tools` PRE-APPROVES the listed tools without a prompt. Only the
 * tracker CLI is granted. `Read` and `git diff`/`git log` are excluded on
 * purpose: a bare `Read` covers files outside the project, and git's
 * `--output=<file>` writes to disk.
 */
const ALLOWED_GRANTS: readonly string[] = ['Bash(rea tasks:*)'];

function frontMatter(content: string): Record<string, unknown> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(content);
  if (match === null) throw new Error('no front matter');
  return parseYaml(match[1] ?? '') as Record<string, unknown>;
}

describe('spine skills — loadable layout', () => {
  it('enumerates exactly the six SKILL.md files plus the README', async () => {
    const paths = (await enumerateCanonicalFiles())
      .filter((c) => c.source === 'skill')
      .map((c) => c.destRelPath)
      .sort();
    expect(paths).toEqual(EXPECTED_PATHS);
  });

  it.each(SKILLS)('%s: name matches its directory and grants stay narrow', async (skill) => {
    const fm = frontMatter(
      await fs.readFile(path.join(PKG_ROOT, 'spine', skill, 'SKILL.md'), 'utf8'),
    );
    expect(fm['name']).toBe(skill);
    expect(typeof fm['description']).toBe('string');
    const grants = fm['allowed-tools'];
    expect(Array.isArray(grants)).toBe(true);
    for (const grant of grants as unknown[]) expect(ALLOWED_GRANTS).toContain(grant);
  });

  it('refers to sibling skills by their prefixed names', async () => {
    for (const rel of [...SKILLS.map((s) => `${s}/SKILL.md`), 'rea/README.md']) {
      const body = await fs.readFile(path.join(PKG_ROOT, 'spine', rel), 'utf8');
      const stale = body.match(
        /(`|\*\*)(grill|wayfinder|to-spec|to-tickets|implement|code-review)\1/g,
      );
      expect(stale, `${rel} uses an unprefixed skill name`).toBeNull();
    }
  });
});

describe('spine skills — copyArtifacts in the shared .claude/skills/ directory', () => {
  let targetDir: string;

  beforeEach(async () => {
    targetDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rea-spine-copy-'));
  });

  afterEach(async () => {
    await fs.rm(targetDir, { recursive: true, force: true });
  });

  async function seed(rel: string, content: string): Promise<string> {
    const abs = path.join(targetDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
    return abs;
  }

  it('installs every skill at .claude/skills/<name>/SKILL.md', async () => {
    const result = await copyArtifacts(targetDir, { force: false, yes: true });
    const copied = result.copied.filter((p) => p.startsWith('.claude/skills/')).sort();
    expect(copied).toEqual(EXPECTED_PATHS);
  });

  it('never touches a user skill, even under --force', async () => {
    const mine = await seed('.claude/skills/grill/SKILL.md', 'my own grill\n');
    const result = await copyArtifacts(targetDir, { force: true, yes: true });
    expect(await fs.readFile(mine, 'utf8')).toBe('my own grill\n');
    const touched = [...result.copied, ...result.skipped, ...result.overwritten];
    expect(touched).not.toContain('.claude/skills/grill/SKILL.md');
  });

  it('a user directory named like ours is kept under --yes and overwritten under --force', async () => {
    const rel = '.claude/skills/rea-grill/SKILL.md';
    const clash = await seed(rel, 'user content\n');
    const extra = await seed('.claude/skills/rea-grill/notes.md', 'user notes\n');

    const kept = await copyArtifacts(targetDir, { force: false, yes: true });
    expect(kept.skipped).toContain(rel);
    expect(await fs.readFile(clash, 'utf8')).toBe('user content\n');

    const forced = await copyArtifacts(targetDir, { force: true, yes: true });
    expect(forced.overwritten).toContain(rel);
    expect(await fs.readFile(clash, 'utf8')).not.toBe('user content\n');
    expect(await fs.readFile(extra, 'utf8')).toBe('user notes\n');
  });

  it.each(['.claude/skills', '.claude/skills/rea-grill', '.claude/skills/rea-grill/SKILL.md'])(
    'refuses a symlink at %s unless skipLinks names that exact link',
    async (rel) => {
      const target = path.join(targetDir, 'elsewhere');
      if (rel.endsWith('.md')) await fs.writeFile(target, 'mine\n', 'utf8');
      else await fs.mkdir(target);
      const link = path.join(targetDir, rel);
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(target, link);

      const options = { force: true, yes: true };
      await expect(copyArtifacts(targetDir, options)).rejects.toMatchObject({ kind: 'symlink' });
      const other = new Set(['.claude/skills/rea-implement']);
      await expect(
        copyArtifacts(targetDir, { ...options, skipLinks: other }),
      ).rejects.toMatchObject({ kind: 'symlink' });

      await copyArtifacts(targetDir, { ...options, skipLinks: new Set([rel]) });
      if (rel.endsWith('.md')) expect(await fs.readFile(target, 'utf8')).toBe('mine\n');
      else expect(await fs.readdir(target)).toEqual([]);
    },
  );
});
