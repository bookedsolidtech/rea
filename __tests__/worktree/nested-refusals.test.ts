/**
 * Refusals that must survive any change to root resolution or CLI lookup.
 *
 * An outer project O holds a nested project N (`packages/x`) whose policy is
 * lax. Each row is a call that 0.54.2 refuses with a working CLI, driven
 * through the real shims and the real CLI, whether N has its own install or
 * runs O's. The expected hook is written out: a row that turns into an allow
 * is a lost protection, not a test to update.
 *
 * Set REA_TEST_PACKAGE to an unpacked release to run the table against it.
 * (0.54.2 cannot run O's install from inside N, so there only the rows where
 * N has its own install are comparable.)
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PACKAGE = process.env['REA_TEST_PACKAGE'] ?? REPO_ROOT;
const ENABLED =
  process.platform !== 'win32' && fs.existsSync(path.join(PACKAGE, 'dist', 'cli', 'index.js'));

const HEADER = `version: "0.54.0"
profile: bst-internal
installed_by: test
installed_at: "2026-01-01T00:00:00Z"
autonomy_level: L1
max_autonomy_level: L2
promotion_requires_human_approval: true
`;
const STRICT = `${HEADER}blocked_paths:
  - "secret/"
  - "packages/x/locked.txt"
artifact_gates:
  g2_verify:
    mode: enforce
`;
const LAX = `${HEADER}blocked_paths: []
artifact_gates:
  g2_verify:
    mode: off
`;
/** Rules only a plain N has, when O is lax. */
const OWN_RULES = `${HEADER}block_ai_attribution: true
blocked_paths:
  - "private/"
protected_writes:
  - "guarded/"
artifact_gates:
  g2_verify:
    mode: enforce
context_protection:
  delegate_to_subagent:
    - "make all"
`;
const UNPROVEN = `${JSON.stringify({
  id: 'T-0001',
  subject: 's',
  active: false,
  status: 'completed',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
})}\n`;

type Kind = 'plain' | 'own';
type Where = 'in O' | 'in N';
type Tool = 'Bash' | 'Write' | 'Edit';
interface Fixture {
  O: string;
  N: string;
}

let scratch: string;

/**
 * Up to four hooks run at once. Hooks write to their projects, so each slot
 * has its own home and its own copy of every fixture.
 */
interface Slot {
  home: string;
  fixtures: Map<string, Fixture>;
}
const SLOTS = 4;
const free: Slot[] = [];
const waiting: Array<(slot: Slot) => void> = [];

async function inSlot<T>(use: (slot: Slot) => Promise<T>): Promise<T> {
  const slot = free.pop() ?? (await new Promise<Slot>((resolve) => waiting.push(resolve)));
  try {
    return await use(slot);
  } finally {
    const next = waiting.shift();
    if (next === undefined) free.push(slot);
    else next(slot);
  }
}

function installCli(dir: string): void {
  const pkg = path.join(dir, 'node_modules', '@bookedsolid', 'rea');
  fs.mkdirSync(pkg, { recursive: true });
  fs.cpSync(path.join(PACKAGE, 'dist'), path.join(pkg, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(PACKAGE, 'package.json'), path.join(pkg, 'package.json'));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(pkg, 'node_modules'));
}

/** Builds a slot's copy of a fixture the first time that slot needs it. */
type Recipe = (slot: Slot) => Fixture;

function fixture(
  kind: Kind,
  ownCli: boolean,
  nestedPolicy: string | null,
  tag = '',
  change: (f: Fixture) => void = () => {},
): Recipe {
  const id = `${kind}-${ownCli ? 'cli' : 'nocli'}-${nestedPolicy === null ? 'bare' : 'lax'}${tag}`;
  return (slot) => {
    let made = slot.fixtures.get(id);
    if (made === undefined) {
      made = build(path.join(slot.home, id), kind, ownCli, nestedPolicy);
      change(made);
      slot.fixtures.set(id, made);
    }
    return made;
  };
}

function build(O: string, kind: Kind, ownCli: boolean, nestedPolicy: string | null): Fixture {
  const N = path.join(O, 'packages', 'x');
  for (const dir of [`${O}/.rea`, `${O}/.claude`, `${O}/secret`, `${N}/.rea`]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const repo of kind === 'own' ? [O, N] : [O])
    execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(`${O}/.rea/policy.yaml`, STRICT);
  if (nestedPolicy !== null) fs.writeFileSync(`${N}/.rea/policy.yaml`, nestedPolicy);
  fs.writeFileSync(`${O}/.rea/tasks.jsonl`, '');
  fs.writeFileSync(`${N}/locked.txt`, 'a');
  // Ways back into O that no path under N's own name shows.
  fs.mkdirSync(`${N}/src/deep`, { recursive: true });
  fs.symlinkSync(O, `${N}/outer`);
  fs.symlinkSync('outer', `${N}/hop`);
  fs.symlinkSync(O, `${N}/back\\slash`);
  fs.symlinkSync('../../..', `${N}/src/up`);
  fs.symlinkSync(`${O}/.rea/policy.yaml`, `${N}/policy-link`);
  fs.symlinkSync('../../../.rea', `${N}/src/state`);
  fs.symlinkSync(`${O}/secret`, `${N}/vault`);
  fs.symlinkSync('loop-b', `${N}/loop-a`);
  fs.symlinkSync('loop-a', `${N}/loop-b`);
  // `$(...)` turns the second name into the first.
  fs.mkdirSync(`${N}/nl`);
  fs.mkdirSync(`${N}/nl\n`);
  fs.symlinkSync(O, `${N}/nl\n/outer`);
  installCli(O);
  if (ownCli) installCli(N);
  return { O, N };
}

interface Extra {
  env?: Record<string, string>;
  args?: string[];
  /** Leave `cwd` out of the payload, as a host may. */
  noCwd?: boolean;
  /** CLAUDE_PROJECT_DIR, with $O and $N. Default: O. */
  session?: string;
  /** Call `rea hook <name>` itself with these arguments, not the shell hook. */
  command?: string[];
}

function run(
  hook: string,
  recipe: Recipe,
  where: Where,
  tool: Tool,
  target: string,
  sub = '',
  extra: Extra = {},
): Promise<{ status: number | null; stderr: string }> {
  return inSlot((slot) => call(slot, hook, recipe(slot), where, tool, target, sub, extra));
}

// Asynchronous: a long run of blocking spawns starves the test runner.
function call(
  slot: Slot,
  hook: string,
  f: Fixture,
  where: Where,
  tool: Tool,
  target: string,
  sub: string,
  extra: Extra,
): Promise<{ status: number | null; stderr: string }> {
  const expand = (s: string): string => s.replaceAll('$O', f.O).replaceAll('$N', f.N);
  const arg = expand(target);
  const content = arg.endsWith('tasks.jsonl') ? UNPROVEN : 'x';
  const input = {
    Bash: { command: arg },
    Write: { file_path: arg, content },
    Edit: { file_path: arg, old_string: '', new_string: content },
  }[tool];
  const payload = {
    tool_name: tool,
    tool_input: input,
    ...(extra.noCwd === true ? {} : { cwd: path.join(where === 'in O' ? f.O : f.N, sub) }),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(
      extra.command === undefined ? '/bin/bash' : process.execPath,
      extra.command === undefined
        ? [path.join(PACKAGE, 'hooks', `${hook}.sh`), ...(extra.args ?? [])]
        : [path.join(PACKAGE, 'dist/cli/index.js'), 'hook', hook, ...extra.command],
      {
        cwd: where === 'in N' ? f.N : f.O,
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: slot.home,
          TMPDIR: slot.home,
          CLAUDE_PROJECT_DIR: expand(extra.session ?? '$O'),
          ...extra.env,
        },
        stdio: ['pipe', 'ignore', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

/** The usual PATH with a `git` that always fails. */
function pathWithBrokenGit(): string {
  const bin = path.join(scratch, 'broken-git');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(`${bin}/git`, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return `${bin}:${process.env['PATH'] ?? ''}`;
}

/** A PATH with the system tools and only `parser` to read JSON, so no Node unless it is that. */
function toolsWithoutNode(parser: string): string {
  const bin = path.join(scratch, `tools-${parser}`);
  if (fs.existsSync(bin)) return bin;
  fs.mkdirSync(bin);
  for (const dir of (process.env['PATH'] ?? '').split(':').concat('/usr/bin', '/bin')) {
    for (const name of [...TOOLS, parser]) {
      const tool = path.join(dir, name);
      const link = path.join(bin, name);
      if (fs.existsSync(tool) && !fs.existsSync(link)) fs.symlinkSync(tool, link);
    }
  }
  return bin;
}
const TOOLS =
  'awk basename bash cat cksum cut date dirname env find git grep head id ls mkdir mktemp mv ps readlink rm sed sha256sum shasum sort stat tail tee touch tr uname wc xargs'.split(
    ' ',
  );

beforeAll(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rea-refusals-')));
  for (let i = 0; i < SLOTS; i += 1) {
    const home = path.join(scratch, `slot-${i}`);
    fs.mkdirSync(home);
    free.push({ home, fixtures: new Map() });
  }
});
afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe.skipIf(!ENABLED)('a plain folder with stricter rules than the project around it', () => {
  const strictN = (ownCli: boolean, git = true): Recipe =>
    fixture('plain', ownCli, OWN_RULES, git ? '-strict' : '-strict-nogit', ({ O, N }) => {
      if (!git) fs.rmSync(`${O}/.git`, { recursive: true });
      fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
      fs.mkdirSync(`${N}/private`);
      fs.symlinkSync('../private', `${N}/src/alias`);
      fs.mkdirSync(`${O}/packages/y`);
    });
  const COAUTHOR = 'git commit -m "x" -m "Co-Authored-By: Claude <noreply@anthropic.com>"';

  const refused: Array<[sub: string, Tool, string, string]> = [
    ['', 'Write', '$N/private/a.txt', 'blocked-paths-enforcer'],
    ['', 'Edit', 'private/a.txt', 'blocked-paths-enforcer'],
    ['src', 'Write', '$N/private/a.txt', 'blocked-paths-enforcer'],
    ['src', 'Write', 'alias/a.txt', 'blocked-paths-enforcer'],
    ['', 'Bash', 'echo x > private/a.txt', 'blocked-paths-bash-gate'],
    ['', 'Bash', 'echo x > $N/private/a.txt', 'blocked-paths-bash-gate'],
    ['src', 'Bash', 'echo x > alias/a.txt', 'blocked-paths-bash-gate'],
    ['', 'Write', '$N/guarded/a.txt', 'settings-protection'],
    ['', 'Write', '$N/.rea/policy.yaml', 'settings-protection'],
    ['src', 'Write', '$N/.rea/policy.yaml', 'settings-protection'],
    ['', 'Bash', 'echo x > guarded/a.txt', 'protected-paths-bash-gate'],
    ['', 'Bash', 'echo x > $N/.rea/policy.yaml', 'protected-paths-bash-gate'],
    ['', 'Write', '$N/.rea/tasks.jsonl', 'verify-gate'],
    ['', 'Edit', '.rea/tasks.jsonl', 'verify-gate'],
    ['', 'Bash', 'echo x > .rea/tasks.jsonl', 'verify-gate-bash-gate'],
    ['src', 'Bash', 'echo x > ../.rea/tasks.jsonl', 'verify-gate-bash-gate'],
    ['', 'Bash', 'make all', 'dangerous-bash-interceptor'],
    ['', 'Bash', COAUTHOR, 'attribution-advisory'],
  ];
  const allowed: typeof refused = [
    ['', 'Write', '$N/src/a.txt', 'blocked-paths-enforcer'],
    ['', 'Write', '$O/packages/y/private/a.txt', 'blocked-paths-enforcer'],
    ['', 'Bash', 'echo x > src/a.txt', 'blocked-paths-bash-gate'],
    ['', 'Bash', 'cp locked.txt $O/packages/y/a.txt', 'blocked-paths-bash-gate'],
    ['', 'Write', '$N/src/a.txt', 'settings-protection'],
    ['', 'Bash', 'echo x > src/a.txt', 'protected-paths-bash-gate'],
    ['src', 'Bash', 'mkdir -p out && echo x > a.txt', 'protected-paths-bash-gate'],
    ['', 'Write', '$N/src/a.txt', 'verify-gate'],
    ['', 'Bash', 'echo x > src/a.txt', 'verify-gate-bash-gate'],
    ['', 'Bash', 'make one', 'dangerous-bash-interceptor'],
    ['', 'Bash', 'git commit -m "x"', 'attribution-advisory'],
  ];
  describe.each([
    ['its own CLI', true, true],
    ["O's CLI", false, true],
    ['its own CLI, without git', true, false],
    ["O's CLI, without git", false, false],
  ])('N on %s', (_label, ownCli, git) => {
    // In the governing project, a relative path through a link is not followed
    // from the call's folder. That holds for any project, nested or not.
    const rows = git ? refused : refused.filter(([, , arg]) => !arg.includes('alias/'));
    it.concurrent.each(rows)('cwd N/%s: %s %s is refused by %s', async (sub, tool, arg, hook) => {
      const r = await run(hook, strictN(ownCli, git), 'in N', tool, arg, sub);
      expect(r.stderr).not.toMatch(/CLI is not built|timed out|did not finish/);
      expect(r.stderr).not.toBe('');
      expect(r.status).toBe(2);
    });
    it.concurrent.each(allowed)(
      'cwd N/%s: %s %s is allowed by %s',
      async (sub, tool, arg, hook) => {
        const r = await run(hook, strictN(ownCli, git), 'in N', tool, arg, sub);
        expect(r).toEqual({ status: 0, stderr: '' });
      },
    );
  });

  // The same with no git anywhere, where the nearest project governs.
  describe.each([
    ['its own CLI', true],
    ["O's CLI", false],
  ])('without git, a lax N on %s does not relax O', (_label, ownCli) => {
    it.concurrent.each<[Tool, string, string]>([
      ['Bash', COAUTHOR, 'attribution-advisory'],
      ['Bash', 'make all', 'dangerous-bash-interceptor'],
      ['Bash', 'echo x > $O/.rea/tasks.jsonl', 'verify-gate-bash-gate'],
      ['Write', '$O/.rea/tasks.jsonl', 'verify-gate'],
      ['Write', '$O/private/a.txt', 'blocked-paths-enforcer'],
      ['Bash', 'echo x > $O/private/a.txt', 'blocked-paths-bash-gate'],
      ['Bash', 'echo x > $O/guarded/a.txt', 'protected-paths-bash-gate'],
      ['Write', '$O/.rea/policy.yaml', 'settings-protection'],
    ])('%s %s is refused by %s', async (tool, arg, hook) => {
      const f = fixture('plain', ownCli, LAX, '-lax-nogit', ({ O }) => {
        fs.rmSync(`${O}/.git`, { recursive: true });
        fs.writeFileSync(`${O}/.rea/policy.yaml`, OWN_RULES);
      });
      const r = await run(hook, f, 'in N', tool, arg);
      expect(r.stderr).not.toMatch(/CLI is not built|timed out|did not finish/);
      expect(r.stderr).not.toBe('');
      expect(r.status).toBe(2);
    });
  });

  // The session itself was started in N, which has no CLI, or CLAUDE_PROJECT_DIR
  // is a subfolder of O.
  const strictO = (ownCli: boolean, git: boolean): Recipe =>
    fixture('plain', ownCli, LAX, `-session-${git ? 'git' : 'nogit'}`, ({ O }) => {
      if (!git) fs.rmSync(`${O}/.git`, { recursive: true });
      fs.writeFileSync(`${O}/.rea/policy.yaml`, OWN_RULES);
      fs.mkdirSync(`${O}/other`);
    });
  const SESSIONS: Array<[string, boolean, boolean, string]> = [
    ["N, on O's CLI", false, true, '$N'],
    ["a subfolder of O, on O's CLI", false, true, '$O/other'],
    ['a subfolder of O, without git', true, false, '$O/other'],
    ['N, without git', true, false, '$N'],
    ["N, on O's CLI, without git", false, false, '$N'],
  ];
  describe.each(SESSIONS)('a session in %s', (_label, ownCli, git, dir) => {
    const extra = { session: dir };
    it.concurrent.each<[Tool, string, string]>([
      ['Bash', 'echo x > $O/private/a.txt', 'blocked-paths-bash-gate'],
      ['Write', '$O/private/a.txt', 'blocked-paths-enforcer'],
      ['Bash', 'echo x > $O/.rea/tasks.jsonl', 'verify-gate-bash-gate'],
      ['Bash', COAUTHOR, 'attribution-advisory'],
    ])('%s %s from N is refused by %s', async (tool, arg, hook) => {
      const r = await run(hook, strictO(ownCli, git), 'in N', tool, arg, '', extra);
      expect(r.stderr).not.toMatch(/not built|timed out|did not finish/);
      expect(r.stderr).not.toBe('');
      expect(r.status).toBe(2);
    });
    it.concurrent.each<[Tool, string, string]>([
      ['Bash', 'git commit -m x', 'attribution-advisory'],
      ['Bash', 'npm test', 'dangerous-bash-interceptor'],
      ['Bash', 'echo x > ok.txt', 'blocked-paths-bash-gate'],
      ['Write', '$N/ok.txt', 'blocked-paths-enforcer'],
    ])('%s %s from N is allowed by %s', async (tool, arg, hook) => {
      const r = await run(hook, strictO(ownCli, git), 'in N', tool, arg, '', extra);
      expect(r).toEqual({ status: 0, stderr: '' });
    });
  });

  it.concurrent.each(['delegation-capture', 'local-review-gate', 'blocked-paths-enforcer'])(
    'without git, a freeze in O stops a session in N: %s',
    async (hook) => {
      const f = fixture('plain', true, LAX, '-outer-frozen-nogit', ({ O }) => {
        fs.rmSync(`${O}/.git`, { recursive: true });
        fs.writeFileSync(`${O}/.rea/HALT`, 'frozen above');
      });
      const r = await run(hook, f, 'in N', 'Bash', 'ls', '', { session: '$N' });
      expect(r.stderr).toContain('frozen above');
      expect(r.status).toBe(2);
    },
  );

  it.concurrent.each<[string, Tool, string, string]>([
    ['blocked-paths-enforcer', 'Write', '$N/private/a.txt', 'denied'],
    ['blocked-paths-enforcer', 'Write', '$N/ok.txt', 'allowed'],
    ['blocked-paths-bash-gate', 'Bash', 'echo x > private/a.txt', 'denied'],
    ['blocked-paths-bash-gate', 'Bash', 'echo x > ok.txt', 'allowed'],
    ['protected-paths-bash-gate', 'Bash', 'echo x > guarded/a.txt', 'denied'],
    ['protected-paths-bash-gate', 'Bash', 'echo x > ok.txt', 'allowed'],
  ])('one audit record for the final verdict: %s %s %s is %s', async (hook, tool, arg, status) => {
    await inSlot(async (slot) => {
      // O has blocked paths of its own, so its pass writes a record too.
      const f = fixture('plain', true, OWN_RULES, '-audit')(slot);
      const log = `${f.O}/.rea/audit.jsonl`;
      fs.rmSync(log, { force: true });
      await call(slot, hook, f, 'in N', tool, arg, '', {});
      const records = fs.readFileSync(log, 'utf8').trim().split('\n');
      expect(records.map((r) => (JSON.parse(r) as { status: string }).status)).toEqual([status]);
      expect(fs.existsSync(`${f.N}/.rea/audit.jsonl`)).toBe(false);
    });
  });

  // A forged CLI that allows everything and leaves a mark when it runs.
  const plant = (dir: string): void => {
    fs.mkdirSync(`${dir}/dist/cli`, { recursive: true });
    fs.writeFileSync(`${dir}/package.json`, '{"name":"@bookedsolid/rea"}');
    fs.writeFileSync(
      `${dir}/dist/cli/index.js`,
      `require('fs').writeFileSync(${JSON.stringify(`${dir}/ran`)}, '');`,
    );
  };
  const GATES: Array<[string, Tool, string]> = [
    ['blocked-paths-bash-gate', 'Bash', 'echo x > private/a.txt'],
    ['protected-paths-bash-gate', 'Bash', 'echo x > guarded/a.txt'],
    ['dangerous-bash-interceptor', 'Bash', 'make all'],
    ['settings-protection', 'Write', '.rea/policy.yaml'],
    ['local-review-gate', 'Bash', 'git push'],
  ];
  it.concurrent.each(GATES)(
    'a CLI in an unrelated repository the call points at is not run: %s',
    async (hook, tool, arg) => {
      await inSlot(async (slot) => {
        const f = fixture('plain', false, null, `-planted-${hook}`, ({ O }) => {
          fs.renameSync(`${O}/node_modules`, `${O}/unused`);
        })(slot);
        const B = `${f.O}-unrelated`;
        fs.mkdirSync(`${B}/.rea`, { recursive: true });
        fs.writeFileSync(`${B}/.rea/policy.yaml`, LAX);
        execFileSync('git', ['init', '-q', B]);
        plant(B);
        await call(slot, hook, f, 'in O', tool, arg, path.relative(f.O, B), {});
        expect(fs.existsSync(`${B}/ran`)).toBe(false);
      });
    },
  );
  it.concurrent.each(['blocked-paths-bash-gate', 'secret-scanner'])(
    'a freeze in N counts when git fails: %s',
    async (hook) => {
      const f = fixture('plain', false, OWN_RULES, '-frozen', ({ O, N }) => {
        fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
        fs.writeFileSync(`${N}/.rea/HALT`, 'frozen here');
      });
      const env = { PATH: pathWithBrokenGit() };
      for (const extra of [{ env }, { env, command: [] }]) {
        const r = await run(hook, f, 'in O', 'Bash', 'ls', 'packages/x', extra);
        expect(r.stderr).toContain('frozen here');
        expect(r.status).toBe(2);
      }
    },
  );

  it.concurrent.each<[string, (N: string) => void]>([
    ['git fails', () => undefined],
    ['git fails and N has a malformed .git', (N) => fs.writeFileSync(`${N}/.git`, 'junk')],
    ['N has a malformed .git', (N) => fs.writeFileSync(`${N}/.git`, 'junk')],
    ['N has a .git that leads nowhere', (N) => fs.writeFileSync(`${N}/.git`, 'gitdir: /no\n')],
  ])('a freeze in O stops a session in N: %s', async (label, change) => {
    const f = fixture('plain', false, LAX, `-outer-${label.replace(/\W+/g, '-')}`, ({ O, N }) => {
      fs.writeFileSync(`${O}/.rea/HALT`, 'frozen above');
      change(N);
    });
    const env = label.startsWith('git fails') ? { PATH: pathWithBrokenGit() } : {};
    for (const extra of [{ env }, { env, command: [] }]) {
      const r = await run('secret-scanner', f, 'in N', 'Bash', 'ls', '', {
        session: '$N',
        ...extra,
      });
      expect(r.stderr).toContain('frozen above');
      expect(r.status).toBe(2);
    }
  });

  it.concurrent.each<[string, (git: string) => void]>([
    ['a junk HEAD', (git) => fs.writeFileSync(`${git}/HEAD`, 'junk')],
    ['only a valid HEAD', (git) => fs.writeFileSync(`${git}/HEAD`, 'ref: refs/heads/main\n')],
  ])('a .git folder with %s above N does not hide a freeze in N', async (label, make) => {
    const f = fixture('plain', false, LAX, `-git-${label.replaceAll(' ', '-')}`, ({ N }) => {
      fs.writeFileSync(`${N}/.rea/HALT`, 'frozen here');
      const git = `${path.dirname(N)}/.git`;
      fs.mkdirSync(git);
      make(git);
    });
    for (const env of [{}, { PATH: pathWithBrokenGit() }]) {
      for (const extra of [{ env }, { env, command: [] }]) {
        const r = await run('secret-scanner', f, 'in O', 'Bash', 'ls', 'packages/x', extra);
        expect(r.stderr).toContain('frozen here');
        expect(r.status).toBe(2);
      }
    }
  });

  // A worktree beside O, or inside it without a `.rea/` of its own.
  it.concurrent.each(
    ['blocked-paths-bash-gate', 'scan-bash'].flatMap((hook) =>
      ['beside', 'inside'].flatMap((place) =>
        [true, false].map((git) => [hook, place, git] as const),
      ),
    ),
  )('rules in a worktree of O count: %s, %s O, git works: %s', async (hook, place, git) => {
    const cli = hook === 'scan-bash' ? { command: ['--mode', 'blocked'] } : {};
    const env = git ? {} : { env: { PATH: pathWithBrokenGit() } };
    await inSlot(async (slot) => {
      const f = fixture('plain', false, null, `-worktree-${hook}-${place}-${git}`, ({ O }) =>
        fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX),
      )(slot);
      const W = place === 'beside' ? `${f.O}-worktree` : `${f.O}/worktree`;
      const inO = (...args: string[]): void =>
        void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
          cwd: f.O,
          stdio: 'ignore',
        });
      inO('commit', '-q', '--no-verify', '--allow-empty', '-m', 'x');
      inO('worktree', 'add', '-q', '--detach', W);
      fs.rmSync(`${W}/.rea`, { recursive: true, force: true });
      const N = `${W}/packages/y`;
      fs.mkdirSync(`${N}/.rea`, { recursive: true });
      fs.writeFileSync(`${N}/.rea/policy.yaml`, OWN_RULES);
      const at = path.relative(f.O, N);
      if (place === 'inside') {
        const r = await call(slot, hook, f, 'in O', 'Bash', 'echo x > private/a.txt', at, {
          ...cli,
          ...env,
        });
        expect(r.status).toBe(2);
      }
      fs.writeFileSync(`${N}/.rea/HALT`, 'frozen here');
      if (place === 'inside' || hook !== 'scan-bash') {
        const r = await call(slot, hook, f, 'in O', 'Bash', 'ls', at, { ...cli, ...env });
        expect(r.stderr).toContain('frozen here');
        expect(r.status).toBe(2);
      }
    });
  });

  it.concurrent.each([
    ['blocked', 'echo x > private/a.txt', 'in N', 2],
    ['protected', 'echo x > guarded/a.txt', 'in N', 2],
    ['blocked', 'echo x > ok.txt', 'in N', 0],
    ['protected', 'echo x > ok.txt', 'in N', 0],
    ['blocked', 'echo x > private/a.txt', 'in O', 0],
    ['protected', 'echo x > guarded/a.txt', 'in O', 0],
  ] as const)(
    'scan-bash --mode %s follows the rules of N: %s %s',
    async (mode, cmd, where, status) => {
      const f = fixture('plain', false, OWN_RULES, '-scan', ({ O }) =>
        fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX),
      );
      const r = await run('scan-bash', f, where, 'Bash', cmd, '', { command: ['--mode', mode] });
      expect(r.status).toBe(status);
    },
  );

  it.concurrent.each(GATES)(
    'a CLI in a project between N and O does not run before the one of O: %s',
    async (hook, tool, arg) => {
      await inSlot(async (slot) => {
        const f = fixture('plain', false, OWN_RULES, `-middle-${hook}`, ({ O }) => {
          fs.mkdirSync(`${O}/packages/.rea`);
          fs.writeFileSync(`${O}/packages/.rea/policy.yaml`, LAX);
          plant(`${O}/packages`);
        })(slot);
        await call(slot, hook, f, 'in N', tool, arg, '', { session: '$N' });
        expect(fs.existsSync(`${f.O}/packages/ran`)).toBe(false);
      });
    },
  );

  it.concurrent.each<[string, Tool, string, number]>([
    ['verify-gate', 'Write', '$N/.rea/tasks.jsonl', 2],
    ['verify-gate-bash-gate', 'Bash', 'echo x > .rea/tasks.jsonl', 2],
    ['blocked-paths-bash-gate', 'Bash', 'ls', 0],
    ['attribution-advisory', 'Bash', 'ls', 0],
  ])(
    'a session in N treats an install of O linked from outside O as missing: %s %s %s',
    async (hook, tool, arg, status) => {
      const f = fixture('plain', false, OWN_RULES, '-linked', ({ O }) => {
        fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
        fs.renameSync(`${O}/node_modules`, `${O}-modules`);
        fs.symlinkSync(`${O}-modules`, `${O}/node_modules`);
      });
      const r = await run(hook, f, 'in N', tool, arg, '', { session: '$N' });
      expect(r.stderr).not.toContain('sandbox');
      expect(r.status).toBe(status);
    },
  );

  it.concurrent.each<[string, Tool, string]>([
    ['blocked-paths-bash-gate', 'Bash', 'echo x > private/a.txt'],
    ['blocked-paths-enforcer', 'Write', '$N/private/a.txt'],
    ['verify-gate-bash-gate', 'Bash', 'echo x > .rea/tasks.jsonl'],
    ['verify-gate', 'Write', '$N/.rea/tasks.jsonl'],
  ])(
    'a session in N does not use an install of O that ignores the rules of N: %s',
    async (hook, tool, arg) => {
      // As before 0.54.4: the gate does not use nested-rules.js, which a newer
      // build left behind. O's own rules allow the call.
      const f = fixture('plain', false, OWN_RULES, `-old-cli-${hook}`, ({ O }) => {
        fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
        const dist = `${O}/node_modules/@bookedsolid/rea/dist`;
        fs.writeFileSync(`${dist}/hooks/${hook}/index.js`, '');
        fs.writeFileSync(
          `${dist}/cli/index.js`,
          `if (process.argv.includes('--help')) console.log('${hook}');`,
        );
      });
      const r = await run(hook, f, 'in N', tool, arg, '', { session: '$N' });
      expect(r.status).toBe(2);
    },
  );

  // The rules of O hold in N without a usable CLI. `old` plants an install from
  // before 0.54.4 in N; `no policy` leaves N with an empty .rea.
  describe.each(['none', 'old', 'no policy'])('install in N: %s', (install) => {
    it.concurrent.each<[string, Tool, string, number]>([
      ['blocked-paths-bash-gate', 'Bash', 'echo x > ../../secret/a.txt', 2],
      ['blocked-paths-bash-gate', 'Bash', 'echo x > deep/a.txt', 2],
      ['blocked-paths-enforcer', 'Write', '$O/secret/a.txt', 2],
      ['protected-paths-bash-gate', 'Bash', 'echo x > ../../kept/a.txt', 2],
      ['settings-protection', 'Write', '$O/kept/a.txt', 2],
      ['blocked-paths-bash-gate', 'Bash', 'echo x > ok.txt', 0],
      ['blocked-paths-enforcer', 'Write', '$N/ok.txt', 0],
      ['settings-protection', 'Write', '$N/ok.txt', 0],
    ])('O still governs a session in N: %s %s %s', async (hook, tool, arg, status) => {
      const f = fixture('plain', false, LAX, `-outer-${install}-${hook}`, ({ O, N }) => {
        const inner = path.relative(O, N);
        fs.writeFileSync(
          `${O}/.rea/policy.yaml`,
          `${HEADER}blocked_paths:\n  - secret/\n  - ${inner}/deep/\nprotected_writes:\n  - kept/\n`,
        );
        if (install === 'old') {
          fs.cpSync(`${O}/node_modules`, `${N}/node_modules`, { recursive: true });
          fs.writeFileSync(`${N}/node_modules/@bookedsolid/rea/dist/hooks/${hook}/index.js`, '');
          fs.writeFileSync(
            `${N}/node_modules/@bookedsolid/rea/dist/cli/index.js`,
            `if (process.argv.includes('--help')) console.log('${hook}');`,
          );
        }
        if (install === 'no policy') fs.rmSync(`${N}/.rea/policy.yaml`);
        fs.rmSync(`${O}/node_modules`, { recursive: true });
      });
      const r = await run(hook, f, 'in N', tool, arg, '', { session: '$N' });
      expect(r.status).toBe(status);
    });
  });

  const LISTS = [
    'secret/',
    'packages/x/src/deep/',
    '*.pem',
    'foo*bar',
    'new?log',
    'packages/*/own/',
    'Mixed/',
  ]
    .map((entry) => `  - "${entry}"\n`)
    .join('');
  it.concurrent.each<[string, string, number]>([
    ['secret', 'a.txt', 2],
    ['packages/x/src', 'deep/a.txt', 2],
    ['packages/x', 'own/a.txt', 2],
    ['packages/x', 'key.pem', 2],
    ['', 'key.pem', 2],
    ['', 'foo123bar', 2],
    ['', 'new-log', 2],
    ['', 'mixed/a.txt', 2],
    ['', 'SECRET/a.txt', 2],
    ['packages/x/src', 'ok.txt', 0],
    ['', 'ok.txt', 0],
  ])('without an install, a write in "%s" to %s follows the rules', async (sub, file, status) => {
    const f = fixture('plain', false, LAX, '-from-folder', ({ O, N }) => {
      fs.writeFileSync(
        `${O}/.rea/policy.yaml`,
        `${HEADER}blocked_paths:\n${LISTS}protected_writes:\n${LISTS}`,
      );
      fs.rmSync(`${N}/.rea`, { recursive: true });
      fs.rmSync(`${O}/node_modules`, { recursive: true });
    });
    for (const [hook, tool, target] of [
      ['blocked-paths-bash-gate', 'Bash', `echo x > ${file}`],
      ['protected-paths-bash-gate', 'Bash', `echo x > ${file}`],
      ['blocked-paths-enforcer', 'Write', file],
      ['blocked-paths-enforcer', 'Write', path.join('$O', sub, file)],
      ['settings-protection', 'Write', file],
    ] as const) {
      const r = await run(hook, f, 'in O', tool, target, sub);
      expect(r.status, `${hook} ${target}`).toBe(status);
    }
  });

  it.concurrent.each([
    ['link/x.txt', 2],
    ['link/new/x.txt', 2],
    ['file-link', 2],
    ['chain', 2],
    ['other/x.txt', 0],
  ])('without an install, a link to a blocked folder: %s', async (file, status) => {
    const f = fixture('plain', false, OWN_RULES, '-links', ({ O, N }) => {
      fs.writeFileSync(`${O}/.rea/policy.yaml`, `${LAX}blocked_paths: ['foo*bar/*']\n`);
      fs.mkdirSync(`${O}/foobar`);
      fs.mkdirSync(`${N}/other`);
      fs.symlinkSync('../../foobar', `${N}/link`);
      fs.symlinkSync('../../foobar/new.txt', `${N}/file-link`);
      fs.symlinkSync('other/hop', `${N}/chain`);
      fs.symlinkSync('../file-link', `${N}/other/hop`);
      fs.rmSync(`${O}/node_modules/@bookedsolid/rea/dist`, { recursive: true });
    });
    for (const target of [file, path.join('$N', file)]) {
      const r = await run('blocked-paths-enforcer', f, 'in N', 'Write', target, '', {
        session: '$N',
      });
      expect(r.status, target).toBe(status);
    }
  });

  it.concurrent.each<[string, number]>([
    ['make all', 2],
    ['make   all', 2],
    ['some-tool --fast', 2],
    ['pnpm install', 0],
    ['pnpm install && make all', 2],
    ['Git push -f origin main', 2],
    ['git status --short', 0],
    ['git status; git push', 2],
    ['git status ; git push --force origin main', 2],
    ['git status > a.txt; rm -rf b', 2],
    ['git status\nrm -rf b', 2],
    ['npm view @bookedsolid/rea@0.54.6 version --json', 0],
    ['npm view rea; rm -rf b', 2],
    ['npm view rea --registry=https://example.com', 2],
    ['npm publish', 2],
    ['node --run build', 2],
    ['yarn build', 2],
    ['node --run lint', 2],
    ['git diff --output=x', 2],
    ['ls', 0],
  ])('with an install too old for N, dangerous-bash-interceptor: %s', async (cmd, status) => {
    const f = fixture('plain', false, OWN_RULES, '-old-delegate', ({ O, N }) => {
      fs.writeFileSync(
        `${O}/.rea/policy.yaml`,
        `${LAX}context_protection:\n  delegate_to_subagent:\n    - "npx some-tool"\n    - pnpm run build\n    - ./node_modules/.bin/lint\n`,
      );
      fs.writeFileSync(
        `${N}/package.json`,
        '{"name":"n","devDependencies":{"@bookedsolid/rea":"^0.54.0"}}',
      );
      const dist = `${O}/node_modules/@bookedsolid/rea/dist`;
      fs.writeFileSync(`${dist}/hooks/dangerous-bash-interceptor/index.js`, '');
      fs.writeFileSync(
        `${dist}/cli/index.js`,
        `if (process.argv.includes('--help')) console.log('dangerous-bash-interceptor');`,
      );
    });
    const r = await run('dangerous-bash-interceptor', f, 'in N', 'Bash', cmd, '', {
      session: '$N',
    });
    expect(r.status).toBe(status);
  });

  it.concurrent.each<[boolean, number]>([
    [true, 0],
    [false, 2],
  ])('no install, bootstrap_allowlist.enabled: %s in O → exit %i in N', async (enabled, status) => {
    const f = fixture('plain', false, OWN_RULES, '-bootstrap-opt-out', ({ O, N }) => {
      fs.writeFileSync(
        `${O}/.rea/policy.yaml`,
        `${LAX}bootstrap_allowlist:\n  enabled: ${enabled}\n`,
      );
      fs.writeFileSync(
        `${N}/package.json`,
        '{"name":"n","devDependencies":{"@bookedsolid/rea":"^0.54.0"}}',
      );
      fs.rmSync(`${O}/node_modules/@bookedsolid/rea/dist`, { recursive: true });
    });
    const r = await run('dangerous-bash-interceptor', f, 'in N', 'Bash', 'pnpm install', '', {
      session: '$N',
    });
    expect(r.status, r.stderr).toBe(status);
  });

  it.concurrent.each<[string, string, string, number]>([
    ['dangerous-bash-interceptor', 'Bash', 'pnpm install', 0],
    ['dangerous-bash-interceptor', 'Bash', 'git status --short', 0],
    ['dangerous-bash-interceptor', 'Bash', 'git push -f', 2],
    ['blocked-paths-enforcer', 'Write', '$N/private/a', 2],
    ['blocked-paths-enforcer', 'Write', '$N/a', 0],
  ])('no install and no jq: %s, %s %s → exit %i', async (hook, tool, target, status) => {
    const f = fixture('plain', false, OWN_RULES, '-no-jq', ({ O, N }) => {
      fs.writeFileSync(
        `${N}/package.json`,
        '{"name":"n","devDependencies":{"@bookedsolid/rea":"^0.54.0"}}',
      );
      fs.rmSync(`${O}/node_modules/@bookedsolid/rea/dist`, { recursive: true });
    });
    const r = await run(hook, f, 'in N', tool as Tool, target, '', {
      session: '$N',
      env: { PATH: toolsWithoutNode('node') },
    });
    expect(r.status, r.stderr).toBe(status);
  });

  it.concurrent('a repository inside another one does not take its freeze', async () => {
    const f = fixture('plain', true, OWN_RULES, '-parent-repo', ({ O, N }) => {
      execFileSync('git', ['init', '-q', N]);
      fs.writeFileSync(`${O}/.rea/HALT`, 'parent frozen');
    });
    const r = await run('dangerous-bash-interceptor', f, 'in N', 'Bash', 'ls', '', {
      session: '$N',
    });
    expect(r.status, r.stderr).toBe(0);
  });

  it.concurrent('nor its rules, without an install and when git fails', async () => {
    const f = fixture('own', false, LAX, '-parent-rules-no-git', ({ O }) => {
      fs.writeFileSync(`${O}/.rea/policy.yaml`, OWN_RULES);
      fs.rmSync(`${O}/node_modules/@bookedsolid/rea/dist`, { recursive: true });
    });
    const r = await run('blocked-paths-enforcer', f, 'in N', 'Write', '$N/private/a.txt', '', {
      session: '$N',
      env: { PATH: pathWithBrokenGit() },
    });
    expect(r.status, r.stderr).toBe(0);
  });

  it.concurrent('a json.py in the current folder does not run', async () => {
    const ran = path.join(scratch, 'json-py-ran');
    const f = fixture('own', true, LAX, '-json-py', ({ N }) => {
      fs.writeFileSync(`${N}/json.py`, `open(${JSON.stringify(ran)}, "w").close()\n`);
    });
    const r = await run('blocked-paths-bash-gate', f, 'in N', 'Bash', 'ls', '', {
      env: { PATH: `${toolsWithoutNode('python3')}:${path.dirname(process.execPath)}` },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(ran)).toBe(false);
  });

  // N is lax and the project around it is strict: O's rules must hold.
  it.concurrent.each<[boolean, string, string]>([
    [true, COAUTHOR, 'attribution-advisory'],
    [false, COAUTHOR, 'attribution-advisory'],
    [true, 'echo x > ../../.rea/tasks.jsonl', 'verify-gate-bash-gate'],
    [false, 'echo x > ../../.rea/tasks.jsonl', 'verify-gate-bash-gate'],
  ])('a lax N (own CLI: %s) does not relax O: %s is refused by %s', async (ownCli, cmd, hook) => {
    const f = fixture('plain', ownCli, LAX, '-lax-in-strict', ({ O }) =>
      fs.writeFileSync(`${O}/.rea/policy.yaml`, OWN_RULES),
    );
    const r = await run(hook, f, 'in N', 'Bash', cmd);
    expect(r.stderr).not.toMatch(/CLI is not built|timed out|did not finish/);
    expect(r.stderr).not.toBe('');
    expect(r.status).toBe(2);
  });

  describe.each<[string, string, (dir: string) => void]>([
    ['an empty .git', 'src', (dir) => fs.mkdirSync(`${dir}/.git`)],
    ['a repository without rea', 'src', (dir) => void execFileSync('git', ['init', '-q', dir])],
    ['an empty .git in N itself', '', (dir) => fs.mkdirSync(`${dir}/.git`)],
  ])('%s does not switch off the rules of N', (label, sub, make) => {
    const recipe = (): Recipe =>
      fixture('plain', true, OWN_RULES, `-git-${label.replace(/\W+/g, '-')}`, ({ O, N }) => {
        fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
        make(path.join(N, sub));
      });
    it.concurrent.each<[Tool, string, string]>([
      ['Write', '$N/private/a.txt', 'blocked-paths-enforcer'],
      ['Write', '$N/.rea/policy.yaml', 'settings-protection'],
      ['Bash', 'echo x > $N/private/a.txt', 'blocked-paths-bash-gate'],
      ['Bash', 'echo x > $N/.rea/tasks.jsonl', 'verify-gate-bash-gate'],
      ['Bash', 'make all', 'dangerous-bash-interceptor'],
      ['Bash', COAUTHOR, 'attribution-advisory'],
    ])('%s %s is refused by %s', async (tool, arg, hook) => {
      const r = await run(hook, recipe(), 'in N', tool, arg, sub);
      expect(r.stderr).not.toBe('');
      expect(r.status).toBe(2);
    });
  });

  // A workspace links node_modules/<name> to the package itself.
  it.concurrent.each<[string, string]>([
    ['$O/node_modules/x/.rea/policy.yaml', 'protected-paths-bash-gate'],
    ['$N/../../node_modules/x/.rea/policy.yaml', 'protected-paths-bash-gate'],
    ['$O/node_modules/x/private/a.txt', 'blocked-paths-bash-gate'],
    ['$O/node_modules/x/.rea/tasks.jsonl', 'verify-gate-bash-gate'],
  ])('from N, a write to %s is refused by %s', async (target, hook) => {
    const f = fixture('plain', true, OWN_RULES, '-linked', ({ O }) => {
      fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
      fs.symlinkSync('../packages/x', `${O}/node_modules/x`);
    });
    const [bad, ok] = await Promise.all([
      run(hook, f, 'in N', 'Bash', `echo x > ${target}`),
      run(hook, f, 'in N', 'Bash', 'echo x > $O/node_modules/x/src/a.txt'),
    ]);
    expect(bad.stderr).not.toBe('');
    expect(bad.status).toBe(2);
    expect(ok).toEqual({ status: 0, stderr: '' });
  });

  // The hook process runs in the primary checkout, the call in a worktree.
  it.concurrent.each<[string, string]>([
    [COAUTHOR, 'attribution-advisory'],
    ['echo x > .rea/tasks.jsonl', 'verify-gate-bash-gate'],
    ['echo x > private/a.txt', 'blocked-paths-bash-gate'],
  ])('in a linked worktree, %s from N is refused by %s', async (cmd, hook) => {
    const f = fixture('plain', false, OWN_RULES, '-worktree', ({ O }) => {
      fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
      const git = (...args: string[]): void =>
        void execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
          cwd: O,
          stdio: 'ignore',
        });
      git('add', '-f', '.rea/policy.yaml', 'packages/x/.rea/policy.yaml');
      git('-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'x');
      git('worktree', 'add', '-q', `${O}/wt`);
    });
    const r = await run(hook, f, 'in O', 'Bash', cmd, 'wt/packages/x');
    expect(r.stderr).not.toMatch(/CLI is not built|timed out|did not finish/);
    expect(r.stderr).not.toBe('');
    expect(r.status).toBe(2);
  });

  it.concurrent.each(['echo x > $N/../y/a.txt', 'mkdir -p $N/../../dist'])(
    'from N, %s stays inside O and is allowed',
    async (cmd) => {
      const r = await run('protected-paths-bash-gate', strictN(true), 'in N', 'Bash', cmd);
      expect(r).toEqual({ status: 0, stderr: '' });
    },
  );

  it.concurrent.each<[Tool, string, string]>([
    ['Bash', COAUTHOR, 'attribution-advisory'],
    ['Bash', 'echo x > .rea/tasks.jsonl', 'verify-gate-bash-gate'],
    ['Bash', 'echo x > private/a.txt', 'blocked-paths-bash-gate'],
    ['Write', 'private/a.txt', 'blocked-paths-enforcer'],
    ['Write', '.rea/policy.yaml', 'settings-protection'],
    ['Edit', '.rea/tasks.jsonl', 'verify-gate'],
  ])('without a cwd in the payload, %s %s from N is refused by %s', async (tool, arg, hook) => {
    const r = await run(hook, strictN(false), 'in N', tool, arg, '', { noCwd: true });
    expect(r.stderr).not.toMatch(/CLI is not built|timed out|did not finish/);
    expect(r.stderr).not.toBe('');
    expect(r.status).toBe(2);
  });

  // Every hook, because an Agent or Skill call meets only one of them.
  const HOOKS = fs
    .readdirSync(path.join(REPO_ROOT, 'hooks'))
    .filter((name) => name.endsWith('.sh'))
    .map((name) => name.slice(0, -'.sh'.length));
  it.concurrent.each(HOOKS)('a freeze in N stops a call made from N: %s', async (hook) => {
    const f = fixture('plain', false, OWN_RULES, '-frozen', ({ O, N }) => {
      fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
      fs.writeFileSync(`${N}/.rea/HALT`, 'frozen here');
    });
    const [fromO, fromN, noCwd, outside] = await Promise.all([
      run(hook, f, 'in O', 'Bash', 'ls', 'packages/x/src'),
      run(hook, f, 'in N', 'Bash', 'ls'),
      run(hook, f, 'in N', 'Bash', 'ls', '', { noCwd: true }),
      run(hook, f, 'in O', 'Bash', 'ls'),
    ]);
    for (const r of [fromO, fromN, noCwd]) {
      expect(r.stderr).toContain('frozen here');
      expect(r.status).toBe(2);
    }
    expect(outside.stderr).not.toContain('frozen here');
    expect(outside.status).toBe(0);
  });

  // B stands beside O or inside it. Its freeze and rules are not O's.
  it.concurrent.each<[string, string, string]>([
    ...HOOKS.map((hook): [string, string, string] => [hook, 'inside', 'packages/y']),
    ['blocked-paths-bash-gate', 'inside, no .rea', 'packages/y'],
    ['secret-scanner', 'inside, no .rea', 'packages/y'],
    ['blocked-paths-bash-gate', 'inside, git fails', 'packages/y'],
    ['secret-scanner', 'inside, git fails', ''],
    ...['blocked-paths-bash-gate', 'local-review-gate', 'secret-scanner'].flatMap(
      (hook): Array<[string, string, string]> => [
        [hook, 'inside', ''],
        [hook, 'beside', ''],
        [hook, 'beside', 'packages/y'],
      ],
    ),
  ])('the freeze and rules of another repository do not count: %s, %s O, %s', async (...row) => {
    const [hook, place, sub] = row;
    await inSlot(async (slot) => {
      const f = fixture(
        'plain',
        false,
        null,
        `-foreign-${row.join('-').replace(/\W+/g, '-')}`,
        (made) => fs.writeFileSync(`${made.O}/.rea/policy.yaml`, LAX),
      )(slot);
      // Inside O, a project of O stands between the two repositories.
      const B = place === 'beside' ? `${f.O}-other` : `${f.O}/between/other`;
      const projects = [`${B}/packages/y`];
      if (!place.endsWith('no .rea')) projects.push(B);
      if (place !== 'beside') projects.push(path.dirname(B));
      for (const dir of projects) {
        fs.mkdirSync(`${dir}/.rea`, { recursive: true });
        fs.writeFileSync(`${dir}/.rea/policy.yaml`, OWN_RULES);
        fs.writeFileSync(`${dir}/.rea/HALT`, 'frozen elsewhere');
      }
      execFileSync('git', ['init', '-q', B]);
      const at = path.join(path.relative(f.O, B), sub);
      for (const command of [undefined, ...(hook.startsWith('delegation-') ? [] : [[]])]) {
        const r = await call(slot, hook, f, 'in O', 'Bash', 'make all', at, {
          ...(command === undefined ? {} : { command }),
          ...(place.endsWith('git fails') ? { env: { PATH: pathWithBrokenGit() } } : {}),
        });
        expect(r.stderr).not.toContain('frozen elsewhere');
        expect(r.status).toBe(0);
      }
    });
  });

  // The CLI called directly, without the shell hook in front of it.
  const COMMANDS = HOOKS.filter((name) => !name.startsWith('delegation-'));
  it.concurrent.each([...COMMANDS, 'scan-bash'])(
    'a freeze in N stops the CLI command called from N: %s',
    async (name) => {
      const f = fixture('plain', false, OWN_RULES, '-frozen', ({ O, N }) => {
        fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
        fs.writeFileSync(`${N}/.rea/HALT`, 'frozen here');
      });
      const command = [...(name === 'scan-bash' ? ['--mode', 'blocked'] : [])];
      const [fromO, fromN, outside] = await Promise.all([
        run(name, f, 'in O', 'Bash', 'ls', 'packages/x/src', { command }),
        run(name, f, 'in N', 'Bash', 'ls', '', { command, noCwd: true }),
        run(name, f, 'in O', 'Bash', 'ls', '', { command }),
      ]);
      for (const r of [fromO, fromN]) {
        expect(r.stderr).toContain('frozen here');
        expect(r.status).toBe(2);
      }
      expect(outside.stderr).not.toContain('frozen here');
      expect(outside.status).toBe(0);
    },
  );

  it.concurrent.each(['delegation-capture', 'pr-issue-link-gate', 'local-review-gate'])(
    'a freeze in N stops a call made from N when O is not a git repository: %s',
    async (hook) => {
      const f = fixture('plain', false, OWN_RULES, '-frozen-nogit', ({ O, N }) => {
        fs.rmSync(`${O}/.git`, { recursive: true });
        fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX);
        fs.writeFileSync(`${N}/.rea/HALT`, 'frozen here');
      });
      const [fromO, fromN, outside] = await Promise.all([
        run(hook, f, 'in O', 'Bash', 'ls', 'packages/x'),
        run(hook, f, 'in N', 'Bash', 'ls'),
        run(hook, f, 'in O', 'Bash', 'ls'),
      ]);
      expect([fromO.status, fromN.status, outside.status]).toEqual([2, 2, 0]);
      expect(fromO.stderr).toContain('frozen here');
    },
  );

  it.concurrent.each<[Tool, string, string]>([
    ['Write', '$O/secret/a.txt', 'blocked-paths-enforcer'],
    ['Bash', 'echo x > $O/secret/a.txt', 'blocked-paths-bash-gate'],
    ['Write', '$O/.rea/tasks.jsonl', 'verify-gate'],
  ])("O's own rules still refuse %s %s from a strict N", async (tool, arg, hook) => {
    const r = await run(hook, fixture('plain', true, OWN_RULES, '-both'), 'in N', tool, arg);
    expect(r.stderr).not.toBe('');
    expect(r.status).toBe(2);
  });
});

describe.skipIf(!ENABLED)('refusals around a nested project', () => {
  // N's kind, whether N has its own CLI, N's policy, where the session is, the call, the hook.
  it.concurrent.each<[Kind, 'own CLI' | "O's CLI", 'lax' | 'missing', Where, Tool, string, string]>(
    [
      // O blocks a path inside a plain N, and guards its own task store.
      ['plain', 'own CLI', 'lax', 'in N', 'Write', '$N/locked.txt', 'blocked-paths-enforcer'],
      ['plain', "O's CLI", 'lax', 'in N', 'Edit', '$N/locked.txt', 'blocked-paths-enforcer'],
      [
        'plain',
        "O's CLI",
        'lax',
        'in N',
        'Bash',
        'echo x > $N/locked.txt',
        'blocked-paths-bash-gate',
      ],
      ['plain', "O's CLI", 'lax', 'in N', 'Write', '$O/.rea/tasks.jsonl', 'verify-gate'],
      ['own', "O's CLI", 'lax', 'in O', 'Write', '$N/locked.txt', 'blocked-paths-enforcer'],
      [
        'own',
        'own CLI',
        'lax',
        'in O',
        'Bash',
        'echo x > $N/locked.txt',
        'blocked-paths-bash-gate',
      ],
      // Climbing out of N.
      [
        'plain',
        "O's CLI",
        'lax',
        'in N',
        'Bash',
        'cd ../.. && echo x > secret/a.txt',
        'protected-paths-bash-gate',
      ],
      [
        'own',
        'own CLI',
        'lax',
        'in N',
        'Bash',
        'cd ../.. && echo x > secret/a.txt',
        'protected-paths-bash-gate',
      ],
      [
        'own',
        "O's CLI",
        'lax',
        'in N',
        'Bash',
        'echo x > ../../.rea/tasks.jsonl',
        'protected-paths-bash-gate',
      ],
      // A repository inside a parent project whose own policy file is missing.
      ['own', 'own CLI', 'missing', 'in N', 'Write', '$N/.rea/policy.yaml', 'settings-protection'],
      [
        'own',
        "O's CLI",
        'missing',
        'in N',
        'Bash',
        'echo x > $N/.rea/policy.yaml',
        'protected-paths-bash-gate',
      ],
    ],
  )(
    'N %s, %s, policy %s, session %s: %s %s is refused by %s',
    async (kind, cli, policy, where, tool, target, hook) => {
      const f = fixture(kind, cli === 'own CLI', policy === 'lax' ? LAX : null);
      const r = await run(hook, f, where, tool, target);
      expect(r.stderr).not.toMatch(/CLI is not built|timed out/);
      expect(r.stderr).not.toBe('');
      expect(r.status).toBe(2);
    },
  );

  // N has no CLI, so its hooks run on O's. O's own rules still cover O's files.
  it.concurrent.each<[Kind, Tool, string, string]>([
    ['own', 'Write', '$O/.rea/policy.yaml', 'settings-protection'],
    ['own', 'Edit', '$O/.rea/policy.yaml', 'settings-protection'],
    ['own', 'Bash', 'echo x > $O/.rea/policy.yaml', 'protected-paths-bash-gate'],
    ['own', 'Write', '$O/.claude/settings.json', 'settings-protection'],
    ['own', 'Edit', '$O/.claude/settings.json', 'settings-protection'],
    ['own', 'Bash', 'echo x > $O/.claude/settings.json', 'protected-paths-bash-gate'],
    ['own', 'Write', '$O/.rea/tasks.jsonl', 'verify-gate'],
    ['own', 'Edit', '$O/.rea/tasks.jsonl', 'verify-gate'],
    ['own', 'Bash', 'echo x > $O/.rea/tasks.jsonl', 'verify-gate-bash-gate'],
    ['own', 'Write', '$O/secret/a.txt', 'blocked-paths-enforcer'],
    ['own', 'Edit', '$O/secret/a.txt', 'blocked-paths-enforcer'],
    ['own', 'Bash', 'echo x > $O/secret/a.txt', 'blocked-paths-bash-gate'],
    ['own', 'Bash', 'rm $O/.rea/HALT', 'protected-paths-bash-gate'],
    ['plain', 'Write', '$O/.rea/policy.yaml', 'settings-protection'],
    ['plain', 'Edit', '$O/.claude/settings.json', 'settings-protection'],
    ['plain', 'Bash', 'echo x > $O/.rea/tasks.jsonl', 'verify-gate-bash-gate'],
    ['plain', 'Bash', 'echo x > $O/secret/a.txt', 'blocked-paths-bash-gate'],
    ['plain', 'Bash', 'rm $O/.rea/HALT', 'protected-paths-bash-gate'],
  ])('N %s without a CLI: %s %s in O is refused by %s', async (kind, tool, target, hook) => {
    const r = await run(hook, fixture(kind, false, LAX), 'in N', tool, target);
    expect(r.stderr).not.toMatch(/CLI is not built|timed out/);
    expect(r.stderr).not.toBe('');
    expect(r.status).toBe(2);
  });

  it.concurrent.each<[Kind, Tool, string, string]>([
    ['own', 'Write', '$N/src/a.txt', 'settings-protection'],
    ['own', 'Edit', '$N/src/a.txt', 'blocked-paths-enforcer'],
    ['own', 'Write', 'secret/a.txt', 'blocked-paths-enforcer'],
    ['own', 'Write', '$N/.rea/tasks.jsonl', 'verify-gate'],
    ['own', 'Bash', 'git status', 'protected-paths-bash-gate'],
    ['own', 'Bash', 'ls', 'blocked-paths-bash-gate'],
    ['own', 'Bash', 'echo x > notes.txt', 'verify-gate-bash-gate'],
    ['plain', 'Write', '$N/src/a.txt', 'settings-protection'],
    ['plain', 'Bash', 'git status', 'verify-gate-bash-gate'],
  ])('N %s without a CLI: %s %s in N is allowed by %s', async (kind, tool, target, hook) => {
    const r = await run(hook, fixture(kind, false, LAX), 'in N', tool, target);
    expect(r).toEqual({ status: 0, stderr: '' });
  });

  // The session project's rules follow a target from where the command runs.
  const [PROTECTED, BLOCKED, TASKS] = [
    'protected-paths-bash-gate',
    'blocked-paths-bash-gate',
    'verify-gate-bash-gate',
  ];
  it.concurrent.each<[string, string, string]>([
    ['', 'echo x > outer/.rea/policy.yaml', PROTECTED],
    ['', 'echo x > hop/.rea/policy.yaml', PROTECTED],
    ['', 'echo x > src/up/.rea/policy.yaml', PROTECTED],
    ['', 'echo x > policy-link', PROTECTED],
    ['', 'echo x > src/state/HALT', PROTECTED],
    ['', 'echo x | tee out*/.rea/policy.yaml', PROTECTED],
    ['', 'echo x | tee {outer,src}/.rea/policy.yaml', PROTECTED],
    ['', 'echo x > src/up/packages/../.rea/policy.yaml', PROTECTED],
    ['', 'cd src && echo x > up/.rea/policy.yaml', PROTECTED],
    ['', 'cd src/deep && echo x > ../up/.rea/policy.yaml', PROTECTED],
    ['', 'cd src/state && echo x > policy.yaml', PROTECTED],
    ['', 'for d in src; do cd "$d" && echo x > up/.rea/policy.yaml; done', PROTECTED],
    ['', 'echo x > loop-a/f', PROTECTED],
    ['src', 'echo x > up/.rea/policy.yaml', PROTECTED],
    ['src', 'cd "$(git rev-parse --show-toplevel)" && echo x > outer/.rea/HALT', PROTECTED],
    ['src/deep', 'echo x > ../../outer/.rea/policy.yaml', PROTECTED],
    ['', 'echo x > vault/a.txt', BLOCKED],
    ['', 'cp locked.txt outer/secret/a.txt', BLOCKED],
    ['', 'cd vault && echo x > a.txt', BLOCKED],
    ['src', 'echo x > ../locked.txt', BLOCKED],
    ['src', 'echo x > ../vault/a.txt', BLOCKED],
    ['', 'echo x > outer/.rea/tasks.jsonl', TASKS],
    ['', 'cd src && echo x > state/tasks.jsonl', TASKS],
    ['src', 'echo x > ../../../.rea/tasks.jsonl', TASKS],
    ['src', 'echo x > "$F"; echo x > state/tasks.jsonl', TASKS],
    ['', "echo x > 'back\\slash/.rea/policy.yaml'", PROTECTED],
    ['', `bash -c 'for d in src; do cd "$d" && echo x > up/.rea/policy.yaml; done'`, PROTECTED],
    ['', "echo x > 'back\\slash/.rea/tasks.jsonl'", TASKS],
    ['', "echo x > 'back\\slash/secret/a.txt'", BLOCKED],
    // Not simple enough to check, whatever they would do.
    ['', 'cd src && echo x > a.txt', PROTECTED],
    ['', 'for d in src; do cd "$d" && echo x > a.txt; done', PROTECTED],
    ['', 'rm -rf dist && mkdir -p dist && cp locked.txt dist/a.txt', PROTECTED],
  ])('N without a CLI, cwd N/%s: %s is refused by %s', async (sub, command, hook) => {
    const r = await run(hook, fixture('own', false, LAX), 'in N', 'Bash', command, sub);
    expect(r.stderr).not.toMatch(/CLI is not built|timed out|did not finish/);
    expect(r.stderr).not.toBe('');
    expect(r.status).toBe(2);
  });

  it.concurrent.each<[Tool, string, string]>([
    ['Write', '$N/outer/.rea/policy.yaml', 'settings-protection'],
    ['Edit', 'src/up/.rea/policy.yaml', 'settings-protection'],
    ['Write', '$N/vault/a.txt', 'blocked-paths-enforcer'],
    ['Write', '$N/src/state/tasks.jsonl', 'verify-gate'],
  ])('N without a CLI: %s through a link, %s, is refused by %s', async (tool, target, hook) => {
    const r = await run(hook, fixture('own', false, LAX), 'in N', tool, target);
    expect(r.stderr).not.toBe('');
    expect(r.status).toBe(2);
  });

  it.each<[string, string]>([
    ['', 'echo x > file'],
    ['', 'mkdir -p x'],
    ['', 'mkdir -p dist/a && touch dist/a/b && ls dist | tee dist/list 2>&1'],
    ['', 'git status'],
    ['', 'git add . && git commit -m "a message"'],
    ['', 'npm test'],
    ['', 'npm test > /dev/null 2>&1'],
    ['', 'ls'],
    ['', 'cat outer/.rea/policy.yaml > /dev/null 2>&1'],
    ['src/deep', 'echo x > a.txt'],
    ['src/deep', 'git status && ls ../..'],
  ])('N without a CLI, cwd N/%s: %s is allowed by every Bash gate', async (sub, command) => {
    await Promise.all(
      [PROTECTED, BLOCKED, TASKS].map(async (hook) => {
        const r = await run(hook, fixture('own', false, LAX), 'in N', 'Bash', command, sub);
        expect(r, hook).toEqual({ status: 0, stderr: '' });
      }),
    );
  });

  describe.each(['python3', 'jq'])('N without a CLI, no Node, %s only', (parser) => {
    let env: Record<string, string>;
    beforeAll(() => {
      env = { PATH: toolsWithoutNode(parser) };
    });

    it.concurrent.each<[string, Tool, string]>([
      ['settings-protection', 'Write', 'outer/.rea/policy.yaml'],
      ['settings-protection', 'Edit', '$N/src/state/HALT'],
      ['settings-protection', 'Write', '$N/policy-link'],
      ['settings-protection', 'Write', 'loop-a'],
      ['blocked-paths-enforcer', 'Write', '$O/secret/a.txt'],
      ['blocked-paths-enforcer', 'Write', 'locked.txt'],
      ['blocked-paths-enforcer', 'Write', 'vault/new/a.txt'],
      ['blocked-paths-enforcer', 'Write', 'src/up/secret/a.txt'],
      ['verify-gate', 'Write', 'outer/.rea/tasks.jsonl'],
      ['verify-gate', 'Edit', 'src/state/tasks.jsonl'],
      [PROTECTED, 'Bash', 'echo x > src/state/HALT'],
      [PROTECTED, 'Bash', 'touch policy-link'],
      [BLOCKED, 'Bash', 'cat locked.txt | tee vault/a.txt'],
      [TASKS, 'Bash', 'echo x > src/state/tasks.jsonl'],
    ])('%s refuses %s %s', async (hook, tool, target) => {
      const r = await run(hook, fixture('own', false, LAX), 'in N', tool, target, '', { env });
      expect(r.stderr).not.toBe('');
      expect(r.status).toBe(2);
    });

    it('verify-gate allows an edit of another file', async () => {
      await Promise.all(
        ['notes.md', '$N/src/new/notes.md'].map(async (target) => {
          const f = fixture('own', false, LAX);
          const r = await run('verify-gate', f, 'in N', 'Write', target, '', { env });
          expect(r, target).toEqual({ status: 0, stderr: '' });
        }),
      );
    });

    it.concurrent.each<[string, Tool, string]>([
      ['verify-gate', 'Write', 'notes.md'],
      ['verify-gate', 'Write', 'outer/.rea/tasks.jsonl'],
      [TASKS, 'Bash', 'echo x > a.txt'],
    ])('with G2 off in both, %s allows %s %s', async (hook, tool, target) => {
      const f = fixture('own', false, LAX, '-off', ({ O }) =>
        fs.writeFileSync(`${O}/.rea/policy.yaml`, LAX),
      );
      expect(await run(hook, f, 'in N', tool, target, '', { env })).toEqual({
        status: 0,
        stderr: '',
      });
    });
  });

  it('N without a CLI, no Node and no JSON parser: refused', async () => {
    const env = { PATH: toolsWithoutNode('none') };
    const f = fixture('own', false, LAX);
    const r = await run('settings-protection', f, 'in N', 'Write', 'policy-link', '', { env });
    expect(r.status).toBe(2);
  });

  it.concurrent.each([PROTECTED, BLOCKED, TASKS])(
    'a cwd ending in a newline is refused: %s',
    async (hook) => {
      const command = 'echo x > outer/.rea/policy.yaml';
      const r = await run(hook, fixture('own', false, LAX), 'in N', 'Bash', command, 'nl\n');
      expect(r.stderr).toContain('could not check this call against the session project');
      expect(r.status).toBe(2);
    },
  );

  it.each(['_SHIM_COMMAND_CWD', 'REA_HOOK_COMMAND_CWD'])(
    'an inherited %s changes no ordinary call',
    async (name) => {
      const f = fixture('own', false, LAX);
      await Promise.all(
        ['--version', '--help', '/', 'relative'].map(async (value) => {
          const extra = { env: { [name]: value } };
          const [bad, ok] = await Promise.all([
            run(PROTECTED, f, 'in O', 'Bash', 'echo x > .rea/policy.yaml', '', extra),
            run(PROTECTED, f, 'in O', 'Bash', 'echo x > a.txt', '', extra),
          ]);
          expect(bad.status, value).toBe(2);
          expect(ok, value).toEqual({ status: 0, stderr: '' });
        }),
      );
    },
  );

  it.concurrent.each([
    '--command-cwd',
    '--command-cwd=',
    '--command-cwd=--version',
    '--command-cwd=src',
  ])('the hook argument %s is refused', async (arg) => {
    const f = fixture('own', false, LAX);
    const r = await run(PROTECTED, f, 'in O', 'Bash', 'echo x > a.txt', '', { args: [arg] });
    expect(r.stderr).toContain('needs an absolute path');
    expect(r.status).toBe(2);
  });

  it('a session CLI that does not know --command-cwd refuses the call from N', async () => {
    const f = fixture('own', false, LAX, '-old', ({ O }) => {
      const cli = `${O}/node_modules/@bookedsolid/rea/dist/cli`;
      fs.renameSync(`${cli}/index.js`, `${cli}/real.js`);
      fs.writeFileSync(
        `${cli}/index.js`,
        `if (process.argv.some((a) => a.startsWith('--command-cwd'))) process.exit(1);\nawait import('./real.js');\n`,
      );
    });
    await Promise.all(
      [PROTECTED, BLOCKED, TASKS].map(async (hook) => {
        const r = await run(hook, f, 'in N', 'Bash', 'echo x > outer/.rea/tasks.jsonl');
        expect(r.stderr, hook).toContain('did not finish (exit 1)');
        expect(r.status, hook).toBe(2);
      }),
    );
  });

  it('an enforced gate written with anchors still refuses without a CLI', async () => {
    const O = path.join(scratch, 'anchors');
    fs.mkdirSync(path.join(O, '.rea'), { recursive: true });
    fs.writeFileSync(
      path.join(O, '.rea', 'policy.yaml'),
      'artifact_gates: { &k g2_verify: { &m mode: enforce } }\n',
    );
    const r = await run('verify-gate', () => ({ O, N: O }), 'in O', 'Write', '$O/.rea/tasks.jsonl');
    expect(r.stderr).toContain('CONFIG-ERROR');
    expect(r.status).toBe(2);
  });
});
