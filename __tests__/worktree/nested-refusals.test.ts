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

function run(
  hook: string,
  recipe: Recipe,
  where: Where,
  tool: Tool,
  target: string,
  sub = '',
  extra: { env?: Record<string, string>; args?: string[] } = {},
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
  extra: { env?: Record<string, string>; args?: string[] },
): Promise<{ status: number | null; stderr: string }> {
  const arg = target.replaceAll('$O', f.O).replaceAll('$N', f.N);
  const content = arg.endsWith('tasks.jsonl') ? UNPROVEN : 'x';
  const input = {
    Bash: { command: arg },
    Write: { file_path: arg, content },
    Edit: { file_path: arg, old_string: '', new_string: content },
  }[tool];
  const payload = {
    tool_name: tool,
    tool_input: input,
    cwd: path.join(where === 'in O' ? f.O : f.N, sub),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(
      '/bin/bash',
      [path.join(PACKAGE, 'hooks', `${hook}.sh`), ...(extra.args ?? [])],
      {
        cwd: where === 'in N' ? f.N : f.O,
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: slot.home,
          TMPDIR: slot.home,
          CLAUDE_PROJECT_DIR: f.O,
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

/** A PATH with the system tools, no Node and only `parser` to read JSON. */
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
  'awk basename bash cat cksum cut date dirname env find git grep head id ls mkdir mktemp mv ps readlink rm sed sort stat tail tee touch tr uname wc xargs'.split(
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
