/**
 * What the shims let through while the rea CLI is missing, and what they
 * must not.
 *
 *   - the install allowlist reads the package.json of the root the install
 *     runs in, and records its allow in the repository's one audit chain;
 *   - an enforced verification gate lets the recovering install and a few
 *     plain read-only commands through, and refuses everything else;
 *   - the editor gate stays precise without jq, and refuses when it cannot
 *     parse the payload at all.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { computeHash } from '../../src/audit/fs.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const VERIFY_EDITOR = path.join(REPO_ROOT, 'hooks', 'verify-gate.sh');
const VERIFY_BASH = path.join(REPO_ROOT, 'hooks', 'verify-gate-bash-gate.sh');
const BLOCKED_BASH = path.join(REPO_ROOT, 'hooks', 'blocked-paths-bash-gate.sh');
const PROTECTED_BASH = path.join(REPO_ROOT, 'hooks', 'protected-paths-bash-gate.sh');

const DECLARES = JSON.stringify({ devDependencies: { '@bookedsolid/rea': '^0.54.0' } });
const UNRELATED = JSON.stringify({ name: 'x' });
const gate = (mode: string): string => `artifact_gates:\n  g2_verify:\n    mode: ${mode}\n`;
const ALLOW = 'rea.bash.bootstrap_allow';

const write = (dir: string, rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const git = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'ignore',
  });
};
function project(dir: string, policy: string, pkg?: string): string {
  write(dir, '.rea/policy.yaml', policy);
  if (pkg !== undefined) write(dir, 'package.json', pkg);
  return dir;
}

interface RunOpts {
  cwd?: string;
  session?: string;
  path?: string;
}
interface Result {
  status: number | null;
  stderr: string;
}

/** Up to four shims run at once. */
let free = 4;
const waiting: Array<() => void> = [];
async function inSlot<T>(use: () => Promise<T>): Promise<T> {
  if (free > 0) free -= 1;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await use();
  } finally {
    const next = waiting.shift();
    if (next === undefined) free += 1;
    else next();
  }
}

/** One test's own repository, and the calls made in it. */
class Box {
  readonly repo: string;
  constructor(readonly scratch: string) {
    this.repo = path.join(scratch, 'repo');
    fs.cpSync(template, this.repo, { recursive: true });
  }

  run = (shim: string, payload: string, opts: RunOpts = {}): Promise<Result> =>
    inSlot(
      () =>
        new Promise((resolve, reject) => {
          const child = spawn('/bin/bash', [shim], {
            cwd: opts.cwd ?? this.repo,
            env: {
              PATH: opts.path ?? process.env['PATH'] ?? '',
              HOME: this.scratch,
              TMPDIR: this.scratch,
              CLAUDE_PROJECT_DIR: opts.session ?? this.repo,
            },
            stdio: ['pipe', 'ignore', 'pipe'],
          });
          let stderr = '';
          child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
          child.on('error', reject);
          child.on('close', (status) => resolve({ status, stderr }));
          // A shim may decide without reading its input.
          child.stdin.on('error', () => {});
          child.stdin.end(payload);
        }),
    );

  bash = (shim: string, command: string, opts: RunOpts = {}): Promise<Result> =>
    this.run(
      shim,
      JSON.stringify({ tool_name: 'Bash', cwd: opts.cwd ?? this.repo, tool_input: { command } }),
      opts,
    );

  edit = async (input: object, missing: string[], cwd = this.repo): Promise<number | null> =>
    (
      await this.run(
        VERIFY_EDITOR,
        JSON.stringify({ tool_name: 'Write', cwd, tool_input: input }),
        { path: pathWithout(...missing) },
      )
    ).status;

  /** A linked worktree of `repo` with its own policy. */
  worktree = (policy: string, pkg?: string): string => {
    const wt = path.join(this.scratch, 'wt');
    git(this.repo, 'worktree', 'add', '-q', wt);
    return project(wt, policy, pkg);
  };
}

type AuditLine = Record<string, unknown> & { hash: string; prev_hash: string; tool_name: string };
function audit(dir: string): AuditLine[] {
  const file = path.join(dir, '.rea', 'audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as AuditLine);
}
const allows = (dir: string): number => audit(dir).filter((l) => l.tool_name === ALLOW).length;

/** A read-only PATH holding only the tools the shims need, minus the named ones. */
function pathWithout(...missing: string[]): string {
  const dir = path.join(shared, `bin-without-${missing.join('-')}`);
  if (fs.existsSync(dir)) return dir;
  fs.mkdirSync(dir);
  const tools =
    'awk basename cat cut date dirname env find git grep head id jq ls mkdir node python3 readlink rm rmdir sed shasum sleep sort stat tail tr uname wc';
  for (const tool of tools.split(' ')) {
    if (missing.includes(tool)) continue;
    const real = spawnSync('/bin/bash', ['-c', `type -P ${tool}`], {
      encoding: 'utf8',
    }).stdout.trim();
    if (real.length > 0) fs.symlinkSync(real, path.join(dir, tool));
  }
  return dir;
}

/** Holds what the tests only read: the PATH folders and an empty repository. */
let shared: string;
let template: string;
beforeAll(() => {
  shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rea-cli-missing-')));
  template = path.join(shared, 'template');
  fs.mkdirSync(template);
  git(template, 'init', '-q');
  git(template, 'commit', '-q', '--allow-empty', '-m', 'init');
});
afterAll(() => {
  fs.rmSync(shared, { recursive: true, force: true });
});

const it = test.extend<{ box: Box }>({
  box: async ({}, use) => {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rea-cli-missing-')));
    await use(new Box(scratch));
    fs.rmSync(scratch, { recursive: true, force: true });
  },
}).concurrent;

describe.each([
  ['blocked-paths-bash-gate', BLOCKED_BASH],
  ['protected-paths-bash-gate', PROTECTED_BASH],
])('install allowlist roots: %s', (_label, shim) => {
  const INSTALL = 'pnpm add -D @bookedsolid/rea';
  // Names a blocked and a protected path, so only the allowlist can pass it.
  const POLICY = 'blocked_paths:\n  - "@bookedsolid/"\nprotected_writes:\n  - "@bookedsolid/"\n';

  it('accepts when the active worktree declares rea and the session root does not', async ({
    box: { repo, bash, worktree },
  }) => {
    project(repo, POLICY, UNRELATED);
    const wt = worktree(POLICY, DECLARES);
    expect((await bash(shim, INSTALL, { cwd: wt })).status).toBe(0);
  });

  it('refuses when only the session root declares rea', async ({
    box: { repo, bash, worktree },
  }) => {
    project(repo, POLICY, DECLARES);
    const wt = worktree(POLICY, UNRELATED);
    expect((await bash(shim, INSTALL, { cwd: wt })).status).toBe(2);
    expect(allows(repo) + allows(wt)).toBe(0);
  });

  it('refuses when the active worktree has no package.json at all', async ({
    box: { repo, bash, worktree },
  }) => {
    project(repo, POLICY, DECLARES);
    expect((await bash(shim, INSTALL, { cwd: worktree(POLICY) })).status).toBe(2);
  });

  it.for([
    ['the session project', 'outer'],
    ['the nested project', 'nested'],
  ])('an allowlist opt-out in %s refuses', async ([_case, where], { box: { repo, bash } }) => {
    const off = `${POLICY}bootstrap_allowlist:\n  enabled: false\n`;
    const on = `${POLICY}bootstrap_allowlist:\n  enabled: true\n`;
    project(repo, where === 'outer' ? off : on, DECLARES);
    const nested = project(
      path.join(repo, 'packages', 'inner'),
      where === 'outer' ? on : off,
      DECLARES,
    );
    expect((await bash(shim, INSTALL, { cwd: nested })).status).toBe(2);
    expect(allows(repo) + allows(nested)).toBe(0);
  });

  it('ignores a package.json planted in a subfolder', async ({ box: { repo, bash } }) => {
    project(repo, POLICY, UNRELATED);
    write(repo, 'planted/package.json', DECLARES);
    expect((await bash(shim, INSTALL, { cwd: path.join(repo, 'planted') })).status).toBe(2);
  });

  it('a worktree allow is chained onto the primary checkout audit log', async ({
    box: { repo, bash, worktree },
  }) => {
    project(repo, POLICY, DECLARES);
    const wt = worktree(POLICY, DECLARES);
    expect((await bash(shim, INSTALL)).status).toBe(0);
    expect((await bash(shim, INSTALL, { cwd: wt, session: wt })).status).toBe(0);
    expect(fs.existsSync(path.join(wt, '.rea', 'audit.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.rea', '.audit.lock'))).toBe(false);
    const lines = audit(repo);
    expect(lines).toHaveLength(2);
    expect(lines[1]?.prev_hash).toBe(lines[0]?.hash);
    for (const { hash, ...rest } of lines) expect(computeHash(rest as never)).toBe(hash);
  });

  it('a worktree waits on the primary checkout lock, and refuses without it', async ({
    box: { repo, bash, worktree },
  }) => {
    project(repo, POLICY, DECLARES);
    const wt = worktree(POLICY, DECLARES);
    fs.mkdirSync(path.join(repo, '.rea', '.audit.lock'));
    expect((await bash(shim, INSTALL, { cwd: wt, session: wt })).status).toBe(2);
    expect(allows(repo) + allows(wt)).toBe(0);
  });

  it.for([
    ['a plain nested project audits to its repository', false],
    ['a nested repository audits to itself', true],
  ])('%s', async ([_case, ownRepo], { box: { repo, bash } }) => {
    project(repo, POLICY, UNRELATED);
    const nested = project(path.join(repo, 'packages', 'inner'), POLICY, DECLARES);
    if (ownRepo) git(nested, 'init', '-q');
    expect((await bash(shim, INSTALL, { cwd: nested })).status).toBe(0);
    expect(allows(ownRepo ? nested : repo)).toBe(1);
    expect(allows(ownRepo ? repo : nested)).toBe(0);
  });
});

describe('enforced verification gate with no CLI: shell commands', () => {
  beforeEach<{ box: Box }>(({ box: { repo } }) => {
    project(repo, gate('enforce'), DECLARES);
    write(repo, '.rea/tasks.jsonl', '');
    fs.symlinkSync(path.join('.rea', 'tasks.jsonl'), path.join(repo, 'tasklog'));
  });

  it.for([
    'pnpm install',
    'pnpm i --frozen-lockfile',
    'npm ci',
    'yarn',
    'pnpm add -D @bookedsolid/rea',
  ])(
    'lets the recovering install through and audits it: %s',
    async (command, { box: { repo, bash } }) => {
      const r = await bash(VERIFY_BASH, command);
      expect(r).toEqual({ status: 0, stderr: '' });
      expect(allows(repo)).toBe(1);
      expect(audit(repo)[0]?.['metadata']).toMatchObject({ shim: 'verify-gate-bash-gate' });
    },
  );

  it.for([
    'pwd',
    'ls',
    'ls -la .rea',
    'cat package.json',
    'head -n 5 README.md',
    'wc -l .rea/tasks.jsonl',
    'grep -rn name package.json',
  ])('lets a plain read-only command through: %s', async (command, { box: { bash } }) => {
    expect(await bash(VERIFY_BASH, command)).toEqual({ status: 0, stderr: '' });
  });

  it.for([
    'echo x > .rea/tasks.jsonl',
    'ls > tasklog',
    'ls >tasklog',
    'cat package.json>>tasklog',
    'cat <package.json',
    'ls && tee tasklog',
    'ls; rm tasklog',
    'ls | tee tasklog',
    'ls || tee tasklog',
    'ls & tee tasklog',
    'ls\ntee tasklog',
    'ls\r\ntee tasklog',
    'ls \\\n> tasklog',
    'tee tasklog',
    'cp package.json tasklog',
    'mv package.json tasklog',
    'sed -i.bak s/a/b/ tasklog',
    'cd .rea',
    'cd .rea && tee tasks.jsonl',
    'sh -c ls',
    "sh -c 'echo x > tasklog'",
    'bash -c "ls"',
    'eval ls',
    'env ls',
    'command ls',
    'sudo ls',
    'xargs ls',
    'X=1 ls',
    'PATH=. ls',
    './ls',
    '/bin/ls',
    'node -e 1',
    'python3 x.py',
    'git status',
    'find . -delete',
    'sort -o tasklog package.json',
    'cat $(tee tasklog)',
    'cat `tee tasklog`',
    'cat <(tee tasklog)',
    'ls $X',
    'ls ${X:=1}',
    'ls "a"',
    "ls 'a'",
    'ls *.json',
    'ls {a,b}',
    'ls ~',
    'ls # x',
    'l\\s',
    'pnpm install && tee tasklog',
    'pnpm install; tee tasklog',
    'pnpm install | tee tasklog',
    'pnpm install\ntee tasklog',
    'pnpm install > tasklog',
    'pnpm install --prefix .rea',
    'pnpm install left-pad',
    'pnpm add -D @bookedsolid/rea@0.1.0',
    'pnpm add -D $PKG',
    'pnpm run build',
    'npx rea init',
    './pnpm install',
    'npm_config_script_shell=./x pnpm install',
    '',
  ])('refuses: %j', async (command, { box: { repo, bash } }) => {
    const r = await bash(VERIFY_BASH, command);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('CONFIG-ERROR');
    expect(allows(repo)).toBe(0);
  });

  it('refuses a read-only name that PATH resolves inside the project', async ({
    box: { repo, bash },
  }) => {
    write(repo, 'bin/ls', '#!/bin/sh\n');
    fs.chmodSync(path.join(repo, 'bin', 'ls'), 0o755);
    const r = await bash(VERIFY_BASH, 'ls', {
      path: `${path.join(repo, 'bin')}:${process.env['PATH'] ?? ''}`,
    });
    expect(r.status).toBe(2);
  });

  it('refuses an install in a folder with a planted package.json', async ({
    box: { repo, bash },
  }) => {
    write(repo, 'planted/package.json', DECLARES);
    const r = await bash(VERIFY_BASH, 'pnpm install', { cwd: path.join(repo, 'planted') });
    expect(r.status).toBe(2);
    expect(allows(repo)).toBe(0);
  });

  it('allows the install from a subfolder that has no package.json of its own', async ({
    box: { repo, bash },
  }) => {
    fs.mkdirSync(path.join(repo, 'src'));
    expect((await bash(VERIFY_BASH, 'pnpm install', { cwd: path.join(repo, 'src') })).status).toBe(
      0,
    );
  });

  it.for([
    ['does not declare rea', UNRELATED],
    ['is not JSON', 'x'],
  ])('refuses an install when package.json %s', async ([_label, pkg], { box: { repo, bash } }) => {
    write(repo, 'package.json', pkg);
    expect((await bash(VERIFY_BASH, 'pnpm install')).status).toBe(2);
  });

  it('refuses an install through a symlinked package.json', async ({
    box: { scratch, repo, bash },
  }) => {
    write(scratch, 'elsewhere.json', DECLARES);
    fs.rmSync(path.join(repo, 'package.json'));
    fs.symlinkSync(path.join(scratch, 'elsewhere.json'), path.join(repo, 'package.json'));
    expect((await bash(VERIFY_BASH, 'pnpm install')).status).toBe(2);
  });

  it('refuses an install whose audit record cannot be written', async ({ box: { repo, bash } }) => {
    write(repo, '.rea/audit.jsonl', 'not json\n');
    expect((await bash(VERIFY_BASH, 'pnpm install')).status).toBe(2);
  });

  it('refuses an install when the policy turns the allowlist off', async ({
    box: { repo, bash },
  }) => {
    write(repo, '.rea/policy.yaml', `${gate('enforce')}bootstrap_allowlist:\n  enabled: false\n`);
    expect((await bash(VERIFY_BASH, 'pnpm install')).status).toBe(2);
  });

  it('decides the same way without jq', async ({ box: { bash } }) => {
    const noJq = pathWithout('jq');
    expect((await bash(VERIFY_BASH, 'pnpm install', { path: noJq })).status).toBe(0);
    expect((await bash(VERIFY_BASH, 'pnpm install > tasklog', { path: noJq })).status).toBe(2);
  });

  it('shadow warns for every command and writes no audit record; off is silent', async ({
    box: { repo, bash },
  }) => {
    for (const command of ['pnpm install', 'ls', 'tee tasklog']) {
      write(repo, '.rea/policy.yaml', gate('shadow'));
      const shadow = await bash(VERIFY_BASH, command);
      expect(shadow.status).toBe(0);
      expect(shadow.stderr).toContain('WARN');
      write(repo, '.rea/policy.yaml', gate('off'));
      expect(await bash(VERIFY_BASH, command)).toEqual({ status: 0, stderr: '' });
    }
    expect(allows(repo)).toBe(0);
  });
});

describe('enforced verification gate with no CLI: edits without jq', () => {
  beforeEach<{ box: Box }>(({ box: { repo } }) => {
    project(repo, gate('enforce'));
    write(repo, '.rea/tasks.jsonl', '');
    fs.mkdirSync(path.join(repo, 'src'));
    fs.symlinkSync(path.join('.rea', 'tasks.jsonl'), path.join(repo, 'tasklog'));
  });

  describe.each([
    ['python3', ['jq']],
    ['node', ['jq', 'python3']],
  ])('parsing with %s', (_label, missing) => {
    it('lets an edit elsewhere through', async ({ box: { repo, edit } }) => {
      expect(
        await edit(
          { file_path: path.join(repo, 'src', 'a.ts'), content: '.rea/tasks.jsonl' },
          missing,
        ),
      ).toBe(0);
    });
    it.for([
      ['by name', '.rea/tasks.jsonl'],
      ['through a symlink', 'tasklog'],
    ])('refuses the task store %s', async ([_case, file], { box: { repo, edit } }) => {
      expect(await edit({ file_path: path.join(repo, file), content: 'x' }, missing)).toBe(2);
    });
    it('refuses the task store relative to the payload cwd', async ({ box: { repo, edit } }) => {
      expect(await edit({ file_path: '../tasklog' }, missing, path.join(repo, 'src'))).toBe(2);
    });
    it('reads notebook_path', async ({ box: { repo, edit } }) => {
      expect(await edit({ notebook_path: path.join(repo, 'tasklog') }, missing)).toBe(2);
    });
    it('refuses a payload it cannot parse', async ({ box: { run } }) => {
      expect(
        (await run(VERIFY_EDITOR, '{"tool_input":', { path: pathWithout(...missing) })).status,
      ).toBe(2);
    });
    it('refuses a path that is not a string', async ({ box: { edit } }) => {
      expect(await edit({ file_path: ['.rea/tasks.jsonl'] }, missing)).toBe(2);
    });
  });

  it('refuses every edit when there is no parser at all', async ({ box: { repo, edit } }) => {
    expect(
      await edit({ file_path: path.join(repo, 'src', 'a.ts') }, ['jq', 'python3', 'node']),
    ).toBe(2);
  });

  it('is not steered by a json module planted in the working directory', async ({
    box: { repo, edit },
  }) => {
    write(
      repo,
      'json.py',
      'def load(f):\n    return {"tool_input": {"file_path": "/x"}}\nloads = load\n',
    );
    expect(await edit({ file_path: path.join(repo, 'tasklog') }, ['jq'])).toBe(2);
  });
});
