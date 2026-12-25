/**
 * The session project's rules applied to a command running in a nested
 * project that has no rea install (`--command-cwd`). A write passes only in a
 * simple form; the default is a refusal.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runBlockedScan, runProtectedScan } from '../../../src/hooks/bash-scanner/index.js';
import { COMMAND_CWD_REFUSED } from '../../../src/hooks/bash-scanner/command-cwd.js';
import type { Verdict } from '../../../src/hooks/bash-scanner/verdict.js';

let O: string;
let N: string;
let home: string;

beforeAll(() => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rea-command-cwd-')));
  home = path.join(root, 'home');
  O = path.join(root, 'o');
  N = path.join(O, 'packages', 'x');
  for (const dir of [`${O}/.rea`, `${O}/secret`, `${O}/.husky`, `${N}/src/deep`, `${home}/.rea`]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(`${O}/.rea/policy.yaml`, 'x');
  fs.writeFileSync(`${N}/plain.txt`, 'x');
  fs.symlinkSync(O, `${N}/outer`);
  fs.symlinkSync('outer/.rea', `${N}/chain`);
  fs.symlinkSync(`${O}/.rea/HALT`, `${N}/dangling`);
  fs.symlinkSync('../../../secret', `${N}/src/vault`);
  fs.symlinkSync(home, `${N}/home`);
  fs.symlinkSync('loop', `${N}/loop`);
  fs.symlinkSync(O, `${N}/back\\slash`);
  fs.symlinkSync(O, `${N}/sp ace`);
  fs.symlinkSync(O, `${N}/~`);
  fs.symlinkSync(O, `${N}/=ls`);
  fs.symlinkSync(`${O}/.rea/policy.yaml`, `${N}/-q`);
  fs.writeFileSync(`${O}/.husky/pre-push`, 'x');
  fs.linkSync(`${O}/.husky/pre-push`, `${N}/hardlink`);
});
afterAll(() => {
  fs.rmSync(path.dirname(O), { recursive: true, force: true });
});

const scan = (cmd: string, sub = ''): { verdict: Verdict; other: Verdict } => {
  const commandCwd = path.join(N, sub);
  return {
    verdict: runProtectedScan(
      { reaRoot: O, commandCwd, policy: {}, stderr: () => {}, passwdHome: home },
      cmd,
    ),
    other: runBlockedScan({ reaRoot: O, commandCwd, blockedPaths: ['secret/'] }, cmd),
  };
};

describe('--command-cwd: refused by a rule', () => {
  it.each<[string, string]>([
    ['echo x > outer/.rea/policy.yaml', ''],
    ['echo x > outer/.REA/Policy.yaml', ''],
    ['echo x > chain/policy.yaml', ''],
    ['echo x >> chain/../.rea/policy.yaml', ''],
    ['echo x > dangling', ''],
    ['echo x > ../outer/.rea/HALT', 'src'],
    ['touch ../../outer/.husky/commit-msg', 'src/deep'],
    ['mkdir -p outer/.husky/_', ''],
    ['echo x | tee a.txt outer/.rea/policy.yaml', ''],
    ['touch -- -q', ''],
    ['echo x > home/.rea/registry.json', ''],
    ['ls > a.txt; ls > chain/policy.yaml', ''],
    ['ls > a.txt\nls > chain/policy.yaml', ''],
    ['echo x &> chain/policy.yaml', ''],
    ['echo x >| chain/policy.yaml', ''],
    ['echo x 3> chain/policy.yaml', ''],
    ['echo x > a.txt > chain/policy.yaml', ''],
  ])('%s', (cmd, sub) => {
    const { verdict } = scan(cmd, sub);
    expect(verdict.verdict).toBe('block');
    expect(verdict.hit_pattern).not.toBe(COMMAND_CWD_REFUSED);
  });

  it.each(['echo x > outer/secret/a', 'mkdir src/vault/d', 'tee src/vault/a'])(
    'blocked_paths: %s',
    (cmd) => {
      expect(scan(cmd).other).toMatchObject({ verdict: 'block', hit_pattern: 'secret/' });
    },
  );

  it.skipIf(process.platform !== 'darwin')('a second spelling of the root (firmlink)', () => {
    const cmd = `echo x > /System/Volumes/Data${O}/.rea/policy.yaml`;
    expect(scan(cmd).verdict.verdict).toBe('block');
  });
});

describe('--command-cwd: refused because it is not a simple write', () => {
  it.each([
    'echo x >! a.txt',
    'echo x >!a.txt',
    'echo x >>! a.txt',
    'echo x >&! a.txt',
    'echo x &>! a.txt',
    'echo x &>>! outer/.rea/policy.yaml',
    // The two bypasses that led to the allowlist.
    "echo x > 'back\\slash/.rea/policy.yaml'",
    `bash -c 'for d in src; do cd "$d" && echo x > vault/a; done'`,
    // Quoting, escapes and expansions, in the target or anywhere else.
    'echo x > back\\\\slash/.rea/policy.yaml',
    'echo x > "sp ace/.rea/policy.yaml"',
    "echo x > $'outer/.rea/policy.yaml'",
    'echo x > out*/.rea/policy.yaml',
    'echo x > oute?/.rea/policy.yaml',
    'echo x > [o]uter/.rea/policy.yaml',
    'echo x | tee {outer,src}/.rea/policy.yaml',
    'echo x > ~/f',
    'echo x > "~/.rea/policy.yaml"',
    'echo x > $D/f',
    'echo x > $(cat f)',
    'echo x > `cat f`',
    'echo x > =ls/.rea/policy.yaml',
    'echo x > a.txt # comment',
    'echo x > \u00fcber',
    'echo x > a.txt\r',
    "echo 'x' > a.txt",
    // Another directory, or a shell in a shell.
    'cd src && echo x > a.txt',
    'pushd src; echo x > a.txt',
    'env -C src touch a.txt',
    'env touch a.txt',
    'command touch a.txt',
    'eval echo x > a.txt',
    'sh -c ls > a.txt',
    '(echo x > a.txt)',
    '{ echo x > a.txt; }',
    'f() { echo x > a.txt; }; f',
    'if true; then echo x > a.txt; fi',
    'while true; do echo x > a.txt; done',
    'time echo x > a.txt',
    '! echo x > a.txt',
    'CDPATH=/ echo x > a.txt',
    'cat <<E > a.txt\nx\nE',
    'cat < a.txt > b.txt',
    'cat <> a.txt > b.txt',
    // A link made, moved or restored next to a write.
    'ln -s ../.. l; echo x > l/.rea/policy.yaml',
    'ln -s ../.. l',
    'mv src s; echo x > a.txt',
    'cp -R src s; echo x > a.txt',
    'rm outer; echo x > a.txt',
    'tar xf a.tar; echo x > a.txt',
    'git checkout x; echo x > a.txt',
    'npm test > a.txt',
    'node -e 1 > a.txt',
    './run > a.txt',
    'sed -i s/a/b/ a.txt',
    // Targets that cannot be resolved with certainty.
    'echo x > loop/a',
    'echo x > plain.txt/a',
    'echo x > none/../a.txt',
    'echo x > hardlink',
    'echo x > /dev/fd/3',
    'echo x > /proc/self/cwd/outer/a',
    'echo x > /.vol/1/2',
    'echo x > plain.txt/..namedfork/data',
  ])('%s', (cmd) => {
    for (const v of Object.values(scan(cmd))) expect(v.verdict).toBe('block');
    expect(scan(cmd).verdict).toMatchObject({ hit_pattern: COMMAND_CWD_REFUSED });
    expect(scan(cmd).verdict.reason).toContain('Install rea in this project');
  });

  it('a directory that does not exist or is not absolute', () => {
    for (const commandCwd of [path.join(N, 'gone'), 'src', '']) {
      const ctx = { reaRoot: O, commandCwd, policy: {}, stderr: () => {} };
      expect(runProtectedScan(ctx, 'echo x > a.txt').verdict).toBe('block');
    }
  });
});

describe('--command-cwd: allowed', () => {
  it.each<[string, string]>([
    ['echo x > file', ''],
    ['echo hello world >> src/file.txt', ''],
    ['echo x > file', 'src/deep'],
    ['mkdir -p x', ''],
    ['mkdir -p new/a/b && touch new/a/b/c', ''],
    ['ls -la | tee list.txt 2>&1', ''],
    ['echo x > plain.txt; cat plain.txt', ''],
    ['git status', ''],
    ['git add . && git commit -m "a (quoted) message"', ''],
    ['npm test', ''],
    ['npm test > /dev/null 2>&1', ''],
    ['cd src && ls', ''],
    ['ls', ''],
  ])('%s', (cmd, sub) => {
    const { verdict, other } = scan(cmd, sub);
    expect(verdict).toEqual({ verdict: 'allow' });
    expect(other).toEqual({ verdict: 'allow' });
  });

  it('changes nothing without a command directory', () => {
    const ctx = { reaRoot: O, policy: {}, stderr: () => {} };
    expect(runProtectedScan(ctx, 'cd src && cp "a b" c').verdict).toBe('allow');
  });
});
