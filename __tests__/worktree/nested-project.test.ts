/**
 * A session working inside a subfolder that is its own project.
 *
 * CLAUDE_PROJECT_DIR names the outer project, which has the rea install;
 * the subfolder has its own `.rea/` but no installed CLI. The shims must run
 * the outer install, governed by the SUBFOLDER's policy, and must still
 * refuse when no usable CLI exists anywhere. The Node resolver must pick the
 * same root as the shell for the same inputs.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runProtectedPathsBashGate } from '../../src/hooks/protected-paths-bash-gate/index.js';
import { resolveHookRoots } from '../../src/lib/worktree-roots.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HOOKS = path.join(REPO_ROOT, 'hooks');
const DANGEROUS = 'git push --force origin main';

let scratch: string;
let outer: string;
let nested: string;

const gitInit = (dir: string): void => {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
};
const reaDir = (dir: string): string => {
  const d = path.join(dir, '.rea');
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const writePolicy = (dir: string, extra = ''): void =>
  fs.writeFileSync(path.join(reaDir(dir), 'policy.yaml'), `version: "1"\n${extra}`);
const localReview = (mode: string): string => `review:\n  local_review:\n    mode: ${mode}\n`;

/** A stand-in CLI: answers the probe and policy-get, reports what it was given. */
function installCli(dir: string, tag: string): void {
  const pkg = path.join(dir, 'node_modules', '@bookedsolid', 'rea');
  fs.mkdirSync(path.join(pkg, 'dist', 'cli'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"@bookedsolid/rea"}');
  // As in a build from 0.54.4 or later; without it the install counts as too old.
  const gate = path.join(pkg, 'dist', 'hooks', 'dangerous-bash-interceptor');
  fs.mkdirSync(gate, { recursive: true });
  fs.writeFileSync(path.join(gate, 'index.js'), "import '../_lib/nested-rules.js';");
  fs.writeFileSync(
    path.join(pkg, 'dist', 'cli', 'index.js'),
    `const fs = require('fs');
const a = process.argv.slice(2);
if (a.includes('--help')) { console.log('Usage: rea hook ' + a[1]); process.exit(0); }
if (a[1] === 'policy-get') {
  const text = fs.readFileSync(process.env.REA_ROOT + '/.rea/policy.yaml', 'utf8');
  const m = /mode: (\\w+)/.exec(text);
  if (a[2] === 'review.local_review') process.stdout.write(m ? JSON.stringify({ mode: m[1] }) : 'null');
  process.exit(0);
}
fs.readFileSync(0);
console.log('ran ${tag} for ' + process.env.REA_ROOT);
`,
  );
}

function runHook(
  hook: string,
  cwd: string,
  opts: {
    command?: string;
    payloadCwd?: string;
    env?: Record<string, string>;
    hooksDir?: string;
  } = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('/bin/bash', [path.join(opts.hooksDir ?? HOOKS, hook)], {
    cwd,
    encoding: 'utf8',
    input: JSON.stringify({
      tool_name: 'Bash',
      tool_input: { command: opts.command ?? DANGEROUS },
      cwd: opts.payloadCwd ?? cwd,
    }),
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: scratch,
      TMPDIR: scratch,
      CLAUDE_PROJECT_DIR: outer,
      ...opts.env,
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** The hooks with 0.54.2's halt-check.sh kept beside the current runtime. */
function mixedInstall(): string {
  const dir = path.join(scratch, 'mixed-hooks');
  fs.cpSync(HOOKS, dir, { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, '__tests__/hooks/_lib/fixtures/halt-check-0.54.2.sh'),
    path.join(dir, '_lib', 'halt-check.sh'),
  );
  return dir;
}

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rea-nested-')));
  outer = path.join(scratch, 'outer');
  nested = path.join(outer, 'packages', 'inner');
  gitInit(outer);
  writePolicy(outer);
  fs.mkdirSync(nested, { recursive: true });
});
afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('shims: nested project without its own CLI', () => {
  it.each([
    ['its own git repository', true],
    ['a plain folder', false],
  ])('runs the session install for %s, under the nested root', (_label, ownRepo) => {
    if (ownRepo) gitInit(nested);
    writePolicy(nested);
    installCli(outer, 'outer');
    const r = runHook('dangerous-bash-interceptor.sh', nested);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`ran outer for ${nested}`);
  });

  it('stays correct on a repeated call, when the verdict cache may be warm', () => {
    writePolicy(nested);
    installCli(outer, 'outer');
    for (let i = 0; i < 2; i += 1) {
      expect(runHook('dangerous-bash-interceptor.sh', nested).stdout).toContain('ran outer');
    }
    const pkg = path.join(outer, 'node_modules', '@bookedsolid', 'rea');
    fs.renameSync(pkg, path.join(scratch, 'moved'));
    fs.symlinkSync(path.join(scratch, 'moved'), pkg);
    const r = runHook('dangerous-bash-interceptor.sh', nested);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('cli-escapes-project');
  });

  it('local-review-gate reads the nested policy (nested off, outer enforced)', () => {
    writePolicy(outer, localReview('enforced'));
    writePolicy(nested, localReview('off'));
    installCli(outer, 'outer');
    const r = runHook('local-review-gate.sh', nested, { command: 'git push' });
    expect(r).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  it('local-review-gate reads the nested policy (nested enforced, outer off)', () => {
    writePolicy(outer, localReview('off'));
    writePolicy(nested, localReview('enforced'));
    installCli(outer, 'outer');
    const r = runHook('local-review-gate.sh', nested, { command: 'git push' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`ran outer for ${nested}`);
  });

  it('the nested install still wins when there is one', () => {
    writePolicy(nested);
    installCli(outer, 'outer');
    installCli(nested, 'inner');
    expect(runHook('dangerous-bash-interceptor.sh', nested).stdout).toContain('ran inner');
  });

  it.each(['dangerous-bash-interceptor.sh', 'local-review-gate.sh'])(
    '%s still refuses when no CLI exists anywhere',
    (hook) => {
      writePolicy(nested, localReview('enforced'));
      const r = runHook(hook, nested);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('the rea CLI is not built');
    },
  );

  it.each(['dangerous-bash-interceptor.sh', 'local-review-gate.sh'])(
    '%s refuses a session install that is a symlink out of its root',
    (hook) => {
      writePolicy(nested, localReview('enforced'));
      const elsewhere = path.join(scratch, 'elsewhere');
      installCli(elsewhere, 'elsewhere');
      fs.symlinkSync(path.join(elsewhere, 'node_modules'), path.join(outer, 'node_modules'));
      const r = runHook(hook, nested);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('cli-escapes-project');
      expect(r.stdout).toBe('');
    },
  );

  it('an escaping nested install is refused, not replaced by the session install', () => {
    writePolicy(nested);
    installCli(outer, 'outer');
    const elsewhere = path.join(scratch, 'elsewhere');
    installCli(elsewhere, 'elsewhere');
    fs.symlinkSync(path.join(elsewhere, 'node_modules'), path.join(nested, 'node_modules'));
    const r = runHook('dangerous-bash-interceptor.sh', nested);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('cli-escapes-project');
  });
});

describe('shims: which `.rea` counts as a project', () => {
  it('an empty `.rea` is skipped and the outer project governs', () => {
    reaDir(nested);
    installCli(outer, 'outer');
    const r = runHook('dangerous-bash-interceptor.sh', nested);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`ran outer for ${outer}`);
  });

  it('an empty `.rea` at CLAUDE_PROJECT_DIR itself is skipped too', () => {
    reaDir(nested);
    fs.writeFileSync(path.join(outer, '.rea', 'HALT'), 'frozen above');
    const r = runHook('dangerous-bash-interceptor.sh', nested, {
      env: { CLAUDE_PROJECT_DIR: nested },
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('REA HALT: frozen above');
  });

  it('a `.rea` holding only HALT still freezes', () => {
    fs.writeFileSync(path.join(reaDir(nested), 'HALT'), 'frozen here');
    installCli(outer, 'outer');
    const r = runHook('dangerous-bash-interceptor.sh', nested, { command: 'ls' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('REA HALT: frozen here');
  });
});

describe('an older halt-check.sh kept by an upgrade', () => {
  it('still hands over to the nested policy', () => {
    writePolicy(outer, localReview('off'));
    writePolicy(nested, localReview('enforced'));
    installCli(outer, 'outer');
    const hooksDir = mixedInstall();
    const review = runHook('local-review-gate.sh', nested, { command: 'git push', hooksDir });
    expect(review.stderr).toBe('');
    expect(review.stdout).toContain(`ran outer for ${nested}`);
    const danger = runHook('dangerous-bash-interceptor.sh', nested, { hooksDir });
    expect(danger.stderr).toBe('');
    expect(danger.stdout).toContain(`ran outer for ${nested}`);
  });

  it('still refuses when no CLI exists anywhere', () => {
    writePolicy(nested);
    const r = runHook('dangerous-bash-interceptor.sh', nested, { hooksDir: mixedInstall() });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('the rea CLI is not built');
    expect(r.stderr).not.toContain('command not found');
  });

  it('every shell copy of the project-root test is the same', () => {
    const bodies = ['halt-check.sh', 'common.sh', 'shim-runtime.sh'].map((f) => {
      const text = fs.readFileSync(path.join(HOOKS, '_lib', f), 'utf8');
      return /^rea_is_project_root\(\) \{\n[\s\S]*?\n\}$/m.exec(text)?.[0];
    });
    expect(bodies[0]).toBeDefined();
    expect(new Set(bodies).size).toBe(1);
  });
});

describe.each([
  ['its own git repository', true],
  ['a plain folder', false],
])('what the outer project still enforces on a nested project: %s', (_label, ownRepo) => {
  // Its protected and blocked paths are covered call by call, with the real
  // CLI, in nested-refusals.test.ts.
  beforeEach(() => {
    if (ownRepo) gitInit(nested);
    writePolicy(outer);
    writePolicy(nested);
  });

  it('its freeze', () => {
    fs.writeFileSync(path.join(outer, '.rea', 'HALT'), 'frozen outside');
    installCli(outer, 'outer');
    const r = runHook('dangerous-bash-interceptor.sh', nested, { command: 'ls' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('REA HALT: frozen outside');
  });

  it(ownRepo ? 'not its audit log: a repository keeps its own' : 'its audit log', async () => {
    const prevEnv = process.env['CLAUDE_PROJECT_DIR'];
    const prevCwd = process.cwd();
    process.env['CLAUDE_PROJECT_DIR'] = outer;
    process.chdir(nested);
    try {
      const tool_input = { command: 'echo x > .rea/policy.yaml' };
      const stdinOverride = JSON.stringify({ tool_input, cwd: nested });
      expect((await runProtectedPathsBashGate({ stdinOverride })).exitCode).toBe(2);
    } finally {
      process.chdir(prevCwd);
      if (prevEnv === undefined) delete process.env['CLAUDE_PROJECT_DIR'];
      else process.env['CLAUDE_PROJECT_DIR'] = prevEnv;
    }
    const has = (dir: string): boolean => fs.existsSync(path.join(dir, '.rea', 'audit.jsonl'));
    expect([has(outer), has(nested)]).toEqual([!ownRepo, ownRepo]);
  });
});

// The two agree except for a plain folder with its own policy or HALT: Node
// takes the git toplevel. The gates then add the folder's own rules on top
// (src/hooks/_lib/nested-rules.ts), so neither project's rules are lost.
describe('the root the shell and Node each resolve', () => {
  function shellRoot(cwd: string, payloadCwd: string): string {
    const r = spawnSync(
      '/bin/bash',
      [
        '-c',
        `set -uo pipefail
source "${HOOKS}/_lib/halt-check.sh"
REA_ROOT=$(rea_root)
proj="$CLAUDE_PROJECT_DIR"
source "${HOOKS}/_lib/shim-runtime.sh"
INPUT=$1
shim_worktree_handoff
printf '%s' "$REA_ROOT"`,
        'probe',
        JSON.stringify({ cwd: payloadCwd }),
      ],
      { cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: outer } },
    );
    expect(r.stderr).toBe('');
    return r.stdout;
  }
  function nodeRoot(cwd: string, payloadCwd: string): string {
    const prevEnv = process.env['CLAUDE_PROJECT_DIR'];
    const prevCwd = process.cwd();
    process.env['CLAUDE_PROJECT_DIR'] = outer;
    process.chdir(cwd);
    try {
      return resolveHookRoots(payloadCwd).localRoot;
    } finally {
      process.chdir(prevCwd);
      if (prevEnv === undefined) delete process.env['CLAUDE_PROJECT_DIR'];
      else process.env['CLAUDE_PROJECT_DIR'] = prevEnv;
    }
  }

  type Marker = 'policy' | 'halt' | 'haltdir' | 'empty' | 'none';
  type Where = 'nested' | 'outer';
  const SHAPES: Array<
    [label: string, ownRepo: boolean, marker: Marker, physical: Where, shell: Where, node: Where]
  > = [
    ['own repo with a policy, working in it', true, 'policy', 'nested', 'nested', 'nested'],
    ['own repo with a policy, only the payload in it', true, 'policy', 'outer', 'outer', 'outer'],
    ['plain folder with a policy, working in it', false, 'policy', 'nested', 'nested', 'outer'],
    [
      'plain folder with a policy, only the payload in it',
      false,
      'policy',
      'outer',
      'outer',
      'outer',
    ],
    ['own repo with an empty .rea', true, 'empty', 'nested', 'nested', 'nested'],
    ['plain folder with an empty .rea', false, 'empty', 'nested', 'outer', 'outer'],
    ['own repo with only HALT', true, 'halt', 'nested', 'nested', 'nested'],
    ['plain folder with only HALT', false, 'halt', 'nested', 'nested', 'outer'],
    ['plain folder with HALT as a directory', false, 'haltdir', 'nested', 'nested', 'outer'],
    ['own repo without .rea', true, 'none', 'nested', 'outer', 'outer'],
  ];
  it.each(SHAPES)('%s', (_label, ownRepo, marker, physical, shell, node) => {
    if (ownRepo) gitInit(nested);
    if (marker === 'policy') writePolicy(nested);
    if (marker === 'empty') reaDir(nested);
    if (marker === 'halt') fs.writeFileSync(path.join(reaDir(nested), 'HALT'), 'x');
    if (marker === 'haltdir') fs.mkdirSync(path.join(reaDir(nested), 'HALT'));
    const cwd = path.join(nested, 'src');
    fs.mkdirSync(cwd);
    const physicalCwd = physical === 'nested' ? cwd : outer;
    const dirOf = (w: Where): string => (w === 'nested' ? nested : outer);
    expect(nodeRoot(physicalCwd, cwd)).toBe(dirOf(node));
    // The shell exits on a HALT instead of returning a root.
    if (marker !== 'halt') expect(shellRoot(physicalCwd, cwd)).toBe(dirOf(shell));
  });
});
