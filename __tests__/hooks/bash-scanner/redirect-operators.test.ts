/**
 * Every redirect operator, in ordinary calls, against each Bash gate's own
 * target.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runBlockedScan, runProtectedScan } from '../../../src/hooks/bash-scanner/index.js';
import { runVerifyGateBashGate } from '../../../src/hooks/verify-gate-bash-gate/index.js';

let root: string;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rea-redirects-')));
  fs.mkdirSync(path.join(root, '.rea'));
  fs.writeFileSync(
    path.join(root, '.rea', 'policy.yaml'),
    `version: "0.54.0"
profile: bst-internal
installed_by: test
installed_at: "2026-01-01T00:00:00Z"
autonomy_level: L1
max_autonomy_level: L2
promotion_requires_human_approval: true
blocked_paths: []
artifact_gates:
  g2_verify:
    mode: enforce
`,
  );
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

type Gate = (cmd: string) => Promise<boolean>;
const GATES: Array<[string, string, Gate]> = [
  [
    'protected paths',
    '.rea/policy.yaml',
    async (cmd) =>
      runProtectedScan({ reaRoot: root, policy: {}, stderr: () => {} }, cmd).verdict === 'block',
  ],
  [
    'blocked paths',
    'secret/a.txt',
    async (cmd) =>
      runBlockedScan({ reaRoot: root, blockedPaths: ['secret/'] }, cmd).verdict === 'block',
  ],
  [
    'task store',
    '.rea/tasks.jsonl',
    async (cmd) => {
      const payload = { tool_name: 'Bash', tool_input: { command: cmd }, cwd: root };
      const r = await runVerifyGateBashGate({
        reaRoot: root,
        stdinOverride: JSON.stringify(payload),
      });
      return r.exitCode === 2;
    },
  ],
];

describe.each(GATES)('%s', (name, target, refuses) => {
  it.each([
    'echo x > T',
    'echo x >> T',
    'echo x >| T',
    'echo x <> T',
    'echo x &> T',
    'echo x &>> T',
    'echo x >& T',
    'echo x >&T',
    'echo x 1>&T',
    'echo x {fd}>&T',
    'echo x >&"T"',
    "echo x >&'T'",
    'exec >&T',
    'exec {fd}>&T',
    'echo x | cat >&T',
    'echo x >&T | cat',
    '(echo x >&T)',
    '{ echo x; } >&T',
    'for i in 1; do echo x >&T; done',
    'while read -r l; do echo x; done >&T',
    'if true; then echo x >&T; fi',
    'f() { echo x; } >&T; f',
    '[[ -n x ]] >&T',
    'echo "$(echo x >&T)"',
    "bash -c 'echo x >&T'",
    'bash <<E\necho x >&T\nE',
    'echo x 2>&1 >&T',
    // An unresolved target earlier in the command hides nothing.
    'echo x >&"$F"; echo x >&T',
    'echo x >&~/f; echo x > T',
    'echo x >! T',
    'echo x >!T',
    'echo x >>! T',
    'echo x >&! T',
    'echo x &>! T',
    'echo x &>>! T',
    'echo x 1>! T',
    'echo x {fd}>!T',
    'echo x >!"T"',
    "echo x >! 'T'",
    'echo x >! \\\nT',
    'echo é >! T',
    '>! T',
    '>! out rm T',
    'cp src T >! out',
    'echo x >! out >! T',
    'echo x 2>&1 >! T',
    'echo x | cat >! T',
    'for i in 1; do echo x >! T; done',
    'echo "$(echo x >! T)"',
    "bash -c 'echo x >! T'",
    "zsh -c 'echo x >! T'",
    "eval 'echo x >! T'",
    'zsh <<E\necho x >! T\nE',
    'f() { echo x >! T; }; f',
    // Only one of the two shells accepts these.
    '(echo x) >! T',
    '{ echo x; } >! T',
    "zsh -c '(echo x) >! T'",
    'echo x >!',
    'echo x >!(T)',
    'echo x >! "$F"',
  ])('%s is refused', async (cmd) => {
    expect(await refuses(cmd.replaceAll('T', target))).toBe(true);
  });

  it.each([
    'echo x 2>&1',
    'echo x >&2',
    'echo x 1>&-',
    'echo x 3>&1-',
    'npm test 2>&1 | tail',
    'echo x >&out.txt',
    'cat < T >&2',
    'cat T 2>&1',
    'cat <<< T',
    'echo x >! notes.txt',
    'echo x >>!notes.txt',
    'cat T >! notes.txt',
    "echo x >'!'",
    "echo x > '!'",
    "echo x >'!' T",
    'echo x >\\! T',
    'echo x > ! T',
    'echo ">! T"',
  ])('%s is allowed', async (cmd) => {
    expect(await refuses(cmd.replaceAll('T', target))).toBe(false);
  });

  // The task-store gate acts only on a target it can resolve.
  it.each(['echo x >&$F', 'echo x >&"${F}"'])('%s', async (cmd) => {
    expect(await refuses(cmd)).toBe(name !== 'task store');
  });
});
