/**
 * An enforced verification gate must not be readable as "off".
 *
 * When the rea CLI cannot run, the verify-gate shims decide from the gate's
 * mode in `.rea/policy.yaml`. The earlier reader took the last `mode:` on a
 * line, so a one-line policy with a sibling gate set to `off` let a direct
 * write to the task store through. Driven end to end through the real shims;
 * the parser's own case matrix is in `_lib/gate-mode-awk.test.ts`.
 *
 * `scripts/tarball-smoke.sh` reads the hook paths below, so they must stay
 * literal `path.join(REPO_ROOT, 'hooks', ...)` calls.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const EDITOR_GATE = path.join(REPO_ROOT, 'hooks', 'verify-gate.sh');
const BASH_GATE = path.join(REPO_ROOT, 'hooks', 'verify-gate-bash-gate.sh');
const RUNTIME = path.join(REPO_ROOT, 'hooks', '_lib', 'shim-runtime.sh');

let repo: string;
beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rea-gate-sec-')));
  fs.mkdirSync(path.join(repo, '.rea'));
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

function run(
  shim: string,
  policy: string,
  toolInput: object,
): { status: number | null; stderr: string } {
  fs.writeFileSync(path.join(repo, '.rea', 'policy.yaml'), policy);
  const r = spawnSync('/bin/bash', [shim], {
    cwd: repo,
    encoding: 'utf8',
    input: JSON.stringify({ cwd: repo, tool_input: toolInput }),
    env: { PATH: process.env['PATH'] ?? '', HOME: repo, CLAUDE_PROJECT_DIR: repo },
  });
  return { status: r.status, stderr: r.stderr };
}

const POLICIES: Array<[label: string, policy: string]> = [
  [
    'one line, a later sibling off',
    'artifact_gates: { g2_verify: { mode: enforce }, g3_review: { mode: off } }\n',
  ],
  [
    'one line, a trailing comment naming off',
    'artifact_gates: { g2_verify: { mode: enforce } } # was mode: off\n',
  ],
  [
    'whole policy as JSON',
    '{"artifact_gates":{"g2_verify":{"mode":"enforce"},"g3_review":{"mode":"off"}}}\n',
  ],
];

describe('an enforced gate stays enforced when the CLI is missing', () => {
  it('the shared runtime under test is the shipped one', () => {
    expect(fs.existsSync(RUNTIME)).toBe(true);
  });

  it.each(POLICIES)('editor write to the task store: %s', (_label, policy) => {
    const r = run(EDITOR_GATE, policy, {
      file_path: path.join(repo, '.rea', 'tasks.jsonl'),
      content: 'x',
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('CONFIG-ERROR');
  });

  it.each(POLICIES)('shell write to the task store: %s', (_label, policy) => {
    const r = run(BASH_GATE, policy, { command: 'echo x > .rea/tasks.jsonl' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('CONFIG-ERROR');
  });

  it('a gate that is off stays off beside an enforced sibling', () => {
    const policy = 'artifact_gates: { g2_verify: { mode: off }, g3_review: { mode: enforce } }\n';
    expect(run(BASH_GATE, policy, { command: 'echo x > .rea/tasks.jsonl' }).status).toBe(0);
  });
});
