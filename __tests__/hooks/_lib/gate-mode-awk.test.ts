/**
 * One behaviour matrix for every copy of the gate-mode awk parser.
 *
 * The parser answers "which mode does THIS gate have?" on paths where the
 * rea CLI cannot run. It ships in four places (shim-runtime.sh, the
 * pre-commit and pre-push templates, and the local-first pre-push template),
 * plus the dogfood copies. The earlier parser took the LAST `mode:` on a
 * line, so on a one-line policy an enforce gate could read as off.
 *
 * Set REA_TEST_AWK to an awk binary (gawk, mawk) to run the matrix on it.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { preCommitHookContent } from '../../../src/cli/install/pre-commit.js';
import { fallbackHookContent, huskyHookContent } from '../../../src/cli/install/pre-push.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`${name} not found`);
  const end = source.indexOf('\n}\n', start);
  if (end < 0) throw new Error(`${name} is not terminated`);
  return source.slice(start, end + 3);
}

let root: string;
beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rea-gate-mode-')));
  fs.mkdirSync(path.join(root, '.rea'));
  const awk = process.env['REA_TEST_AWK'];
  if (awk !== undefined && awk.length > 0) {
    fs.mkdirSync(path.join(root, 'bin'));
    fs.symlinkSync(awk, path.join(root, 'bin', 'awk'));
  }
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function runMode(fn: string, name: string, policy: string, gateKey = ''): string {
  fs.writeFileSync(path.join(root, '.rea', 'policy.yaml'), policy);
  const r = spawnSync('/bin/bash', ['-c', `set -u\n${fn}\n${name}`], {
    encoding: 'utf8',
    env: {
      PATH: `${path.join(root, 'bin')}:${process.env['PATH'] ?? ''}`,
      REA_ROOT: root,
      SHIM_ACTIVE_GATE_KEY: gateKey,
    },
  });
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  return r.stdout;
}

/** `K` is the requested gate, `S` a sibling gate. */
const MATRIX: Array<[label: string, policy: string, expected: string]> = [
  [
    'one line, requested first',
    'artifact_gates: { K: { mode: enforce }, S: { mode: off } }',
    'enforce',
  ],
  [
    'one line, requested last',
    'artifact_gates: { S: { mode: off }, K: { mode: enforce } }',
    'enforce',
  ],
  [
    'one line, off before an enforce sibling',
    'artifact_gates: { K: { mode: off }, S: { mode: enforce } }',
    'off',
  ],
  [
    'one line, shadow before an off sibling',
    'artifact_gates: { K: { mode: shadow }, S: { mode: off } }',
    'shadow',
  ],
  ['compact form', 'artifact_gates: {K:{mode:enforce},S:{mode:off}}', 'enforce'],
  ['compact child line', 'artifact_gates:\n  K:{mode:enforce}\n  S:{mode:off}', 'enforce'],
  [
    'single-quoted values',
    "artifact_gates: { K: { mode: 'enforce' }, S: { mode: 'off' } }",
    'enforce',
  ],
  [
    'double-quoted values',
    'artifact_gates: { K: { mode: "enforce" }, S: { mode: "off" } }',
    'enforce',
  ],
  [
    'quoted keys',
    'artifact_gates: { "K": { "mode": "enforce" }, \'S\': { \'mode\': off } }',
    'enforce',
  ],
  [
    'whole document as one-line JSON',
    '{"artifact_gates":{"K":{"mode":"enforce"},"S":{"mode":"off"}}}',
    'enforce',
  ],
  [
    'whole document as indented JSON',
    '{\n  "artifact_gates": {\n    "K": {\n      "mode": "enforce"\n    },\n    "S": { "mode": "off" }\n  }\n}',
    'enforce',
  ],
  [
    'trailing comment naming another mode',
    'artifact_gates: { K: { mode: enforce } } # was mode: off',
    'enforce',
  ],
  [
    'trailing comment after off',
    'artifact_gates: { K: { mode: off } } # K: { mode: enforce }',
    'off',
  ],
  [
    'other fields before mode',
    'artifact_gates: { K: { ttl: 5, paths: [a, b], mode: enforce }, S: { mode: off } }',
    'enforce',
  ],
  [
    'other fields after mode',
    'artifact_gates: { K: { mode: enforce, ttl: 5 }, S: { mode: off } }',
    'enforce',
  ],
  [
    'no mode of its own, sibling enforce',
    'artifact_gates: { K: { ttl: 5 }, S: { mode: enforce } }',
    'off',
  ],
  ['empty map, sibling enforce', 'artifact_gates: { K: {}, S: { mode: enforce } }', 'off'],
  ['mode of a nested child map', 'artifact_gates: { K: { inner: { mode: enforce } } }', 'off'],
  [
    'parent mode after a nested child map',
    'artifact_gates: { K: { inner: { mode: off }, mode: enforce } }',
    'enforce',
  ],
  [
    'a key that ends with "mode"',
    'artifact_gates: { K: { mode: enforce, old_mode: off } }',
    'enforce',
  ],
  [
    'mode text inside a quoted value',
    'artifact_gates: { K: { mode: enforce, note: "set mode: off, }" } }',
    'enforce',
  ],
  [
    'escaped quote inside a value',
    "artifact_gates: { K: { note: 'it''s, mode: off', mode: enforce } }",
    'enforce',
  ],
  ['key only in a full-line comment', '# K: { mode: enforce }\nversion: "1"', 'off'],
  ['key only in a trailing comment', 'version: "1" # K: { mode: enforce }', 'off'],
  ['key only inside a block scalar', 'note: |\n  K: { mode: enforce }\nversion: "1"', 'off'],
  [
    'requested key is a suffix of another key',
    'artifact_gates: { my_K: { mode: enforce } }',
    'off',
  ],
  ['suffix key in block form', 'artifact_gates:\n  my_K:\n    mode: enforce', 'off'],
  [
    'requested key is a prefix of another key',
    'artifact_gates: { K2: { mode: enforce }, K-old: { mode: enforce } }',
    'off',
  ],
  ['block form', 'artifact_gates:\n  K:\n    mode: enforce\n  S:\n    mode: off', 'enforce'],
  [
    'block form, sibling first',
    'artifact_gates:\n  S:\n    mode: off\n  K:\n    ttl: 5\n    mode: enforce # note',
    'enforce',
  ],
  [
    'block form, no mode of its own',
    'artifact_gates:\n  K:\n    ttl: 5\n  S:\n    mode: enforce',
    'off',
  ],
  [
    'block form, mode of a nested child',
    'artifact_gates:\n  K:\n    inner:\n      mode: enforce',
    'off',
  ],
  ['block form, quoted key', 'artifact_gates:\n  "K":\n    "mode": enforce', 'enforce'],
  [
    'block form, comment and blank lines inside',
    'artifact_gates:\n  K: # gate\n\n# mode: off\n    # mode: off\n    mode: enforce',
    'enforce',
  ],
  [
    'block parents with one-line children',
    'artifact_gates:\n  K: { mode: enforce }\n  S: { mode: off }',
    'enforce',
  ],
  [
    'flow map over several lines',
    'artifact_gates: {\n  K: {\n    mode: enforce\n  }, # mode: off\n  S: { mode: off }\n}',
    'enforce',
  ],
  [
    'anchor and tag before the values',
    'artifact_gates:\n  K: &gate { mode: !!str enforce }',
    'enforce',
  ],
  ['anchors before flow keys', 'artifact_gates: { &k K: { &m mode: enforce } }', 'enforce'],
  ['anchor before a block key', 'artifact_gates:\n  &k K:\n    &m mode: enforce', 'enforce'],
  [
    'anchor before a block key with a flow value',
    '&r artifact_gates:\n  &k K: { mode: enforce }',
    'enforce',
  ],
  ['tags before keys', 'artifact_gates: { !!str K: { !!str mode: enforce } }', 'enforce'],
  [
    'verbatim tags',
    'artifact_gates:\n  !<tag:yaml.org,2002:str> K: { !<tag:yaml.org,2002:str> mode: enforce }',
    'enforce',
  ],
  [
    'tag and anchor before quoted keys',
    'artifact_gates: { !!str &k "K": { &m \'mode\': enforce } }',
    'enforce',
  ],
  ['anchor holding a colon', 'artifact_gates: { &a:b K: { &c:d mode: enforce } }', 'enforce'],
  ['aliased mode', 'x: &m enforce\nartifact_gates:\n  K:\n    mode: *m', 'enforce'],
  ['aliased mode on one line', 'x: &m enforce\nartifact_gates: { K: { mode: *m } }', 'enforce'],
  [
    'aliased mode on the next line',
    'x: &m enforce\nartifact_gates:\n  K:\n    mode:\n      *m',
    'enforce',
  ],
  ['aliased gate', 'x: &g { mode: enforce }\nartifact_gates:\n  K: *g', 'enforce'],
  ['aliased gate on one line', 'x: &g { mode: enforce }\nartifact_gates: { K: *g }', 'enforce'],
  ['merged gate', 'x: &g { mode: enforce }\nartifact_gates:\n  K:\n    <<: *g', 'enforce'],
  ['aliased parent', 'x: &a { K: { mode: enforce } }\nartifact_gates: *a', 'enforce'],
  ['explicit off next to an alias', 'y: *z\nartifact_gates:\n  K:\n    mode: off', 'off'],
  [
    'quoted globs and comments are no aliases',
    'p:\n  - "*.pem"\n  - \'*env\'\n  - src/*.ts # see *x',
    'off',
  ],
  [
    'aliased gate on the next line',
    'x: &g { mode: enforce }\nartifact_gates:\n  K:\n    *g',
    'enforce',
  ],
  ['quoted aliased gate', 'x: &g { mode: enforce }\nartifact_gates: { "K": *g }', 'enforce'],
  [
    'merged gate on one line',
    'x: &g { mode: enforce }\nartifact_gates: { K: { <<: *g } }',
    'enforce',
  ],
  ['merged list', 'x: &g { mode: enforce }\nartifact_gates:\n  K:\n    <<: [*g]', 'enforce'],
  ['merge into all gates', 'x: &a { K: { mode: enforce } }\nartifact_gates:\n  <<: *a', 'enforce'],
  [
    'merge into all gates on one line',
    'x: &a { K: { mode: enforce } }\nartifact_gates: { S: { mode: off }, <<: *a }',
    'enforce',
  ],
  ['merged root', 'x: &a { artifact_gates: { K: { mode: enforce } } }\n<<: *a', 'enforce'],
  ['aliased sibling', 'artifact_gates:\n  x_gate: &g { mode: off }\n  S: *g', 'off'],
  ['aliased sibling on one line', 'x: &g { mode: enforce }\nartifact_gates: { S: *g }', 'off'],
  ['merge into a sibling', 'x: &g { mode: enforce }\nartifact_gates:\n  S:\n    <<: *g', 'off'],
  [
    'merge into a sibling on one line',
    'x: &g { mode: enforce }\nartifact_gates: { S: { <<: *g } }',
    'off',
  ],
  ['merge after the gates', 'artifact_gates:\n  S:\n    mode: off\nz:\n  <<: *g', 'off'],
  ['alias text in quotes', 'x: "K: *m"\ny: \'artifact_gates: *m\'\nz: "<<: *m"', 'off'],
  ['alias text in a block scalar', 'x: |\n  K: *m\n\n  <<: *m\ny: 1', 'off'],
  [
    'quoted hash before an aliased gate',
    'x: &g { mode: enforce }\nartifact_gates: { y: "a #b", K: *g }',
    'enforce',
  ],
  [
    'merge into an anchored gate',
    'x: &g { mode: enforce }\nartifact_gates: &a { K: &b { <<: *g } }',
    'enforce',
  ],
  [
    'merged root in an indented file',
    '  x: &a { artifact_gates: { K: { mode: enforce } } }\n  <<: *a',
    'enforce',
  ],
  [
    'merged root in a multi-line map',
    '{\n  x: &a { artifact_gates: { K: { mode: enforce } } },\n  <<: *a\n}',
    'enforce',
  ],
  ['nested merge in an indented file', '  x: &a { b: 1 }\n  y:\n    <<: *a', 'off'],
  [
    'alias text in quotes over several lines',
    'x: "artifact_gates:\n  { K: *m }"\ny:\n  \'a\n  K: *m\'',
    'off',
  ],
  ['alias text in flow quotes over several lines', '{ x: "artifact_gates:\n  { K: *m }" }', 'off'],
  [
    'gate after quotes over several lines',
    'x: "a\n  b"\nartifact_gates:\n  K:\n    mode: enforce',
    'enforce',
  ],
  ['unrelated alias', 'x: &p [a]\ny: *p\nz:\n  - *p', 'off'],
  ['anchor named like the gate', 'artifact_gates: { &K S: { mode: enforce } }', 'off'],
  [
    'anchored sibling enforce',
    'artifact_gates: { &k K: { mode: off }, &s S: { &m mode: enforce } }',
    'off',
  ],
  [
    'CRLF line endings',
    'artifact_gates:\r\n  K:\r\n    mode: enforce\r\n  S:\r\n    mode: off',
    'enforce',
  ],
  [
    'unterminated map that names the key',
    'broken: {\nartifact_gates:\n  K:\n    mode: enforce',
    'enforce',
  ],
  ['unterminated map without the key', 'broken: {\nversion: "1"', 'off'],
  [
    'flow map on the line after its key',
    'artifact_gates:\n  K:\n    {\n      mode: enforce\n    }',
    'enforce',
  ],
  [
    'flow map after its key, sibling after it',
    'artifact_gates:\n  K:\n    { mode: enforce }\n  S: { mode: off }',
    'enforce',
  ],
  [
    'flow map after its key, enforce sibling after it',
    'artifact_gates:\n  K:\n    { mode: off }\n  S:\n    { mode: enforce }',
    'off',
  ],
  [
    'flow map after its key, block sibling after it',
    'artifact_gates:\n  K:\n    { ttl: 5 }\n  S:\n    mode: enforce',
    'off',
  ],
  [
    'flow map after a comment and blank lines',
    'artifact_gates:\n  K: # gate\n\n# note\n    # note\n    { mode: enforce }',
    'enforce',
  ],
  [
    'flow map after an anchor and a tag on their own lines',
    'artifact_gates:\n  K: &a\n    !!map\n    { mode: enforce }',
    'enforce',
  ],
  ['flow map after a quoted key', 'artifact_gates:\n  "K":\n    { "mode": enforce }', 'enforce'],
  [
    'parent flow map on the next line',
    'artifact_gates:\n  {\n    K:\n      {\n        mode:\n          enforce\n      },\n    S: { mode: off }\n  }',
    'enforce',
  ],
  [
    'nested child flow map on the next line',
    'artifact_gates:\n  K:\n    { inner:\n      { mode: enforce } }',
    'off',
  ],
  [
    'mode value on the next line',
    'artifact_gates:\n  K:\n    mode:\n      enforce\n  S:\n    mode: off',
    'enforce',
  ],
  [
    'quoted mode value after a comment',
    'artifact_gates:\n  K:\n    mode: # note\n      "enforce"',
    'enforce',
  ],
  [
    'mode value as a folded scalar',
    'artifact_gates:\n  K:\n    mode: >-\n      enforce\n    ttl: 5',
    'enforce',
  ],
  ['explicit block key', 'artifact_gates:\n  ? K\n  : { mode: enforce }', 'enforce'],
  ['explicit flow key', 'artifact_gates: { ? K : { ? "mode" : enforce } }', 'enforce'],
  [
    'list holding the map (invalid, fails closed)',
    'artifact_gates:\n  K: [ { ttl: 5 }, { mode: enforce } ]',
    'enforce',
  ],
  [
    'list item holding the mode (invalid, fails closed)',
    'artifact_gates:\n  K:\n    - mode: enforce',
    'enforce',
  ],
  [
    'list of the mode (invalid, fails closed)',
    'artifact_gates:\n  K:\n    mode: [enforce]',
    'enforce',
  ],
  ['list in a sibling', 'artifact_gates: { K: { mode: off }, S: [ { mode: enforce } ] }', 'off'],
  [
    'document marker before a flow map',
    '--- { artifact_gates: { K: { mode: enforce } } }',
    'enforce',
  ],
  ['unterminated list as the mode', 'artifact_gates:\n  K:\n    mode: [enforce # off]', 'enforce'],
  [
    'unterminated map on the line after the key',
    'artifact_gates:\n  K:\n    {\n      mode: off',
    'enforce',
  ],
];

const fill = (policy: string, key: string, sibling: string): string =>
  `${policy.replace(/\bS\b/g, sibling).replace(/(^|[^A-Za-z])K(?![A-Za-z])/g, `$1${key}`)}\n`;

const COPIES: Array<
  [label: string, source: () => string, fn: string, key: string, sibling: string]
> = [
  [
    'hooks/_lib/shim-runtime.sh',
    () => read('hooks/_lib/shim-runtime.sh'),
    '_shim_gate_mode',
    'g2_verify',
    'g1_spec',
  ],
  ['pre-commit template', preCommitHookContent, '_rea_spec_gate_mode', 'g1_spec', 'g2_verify'],
  [
    'pre-push fallback template',
    fallbackHookContent,
    '_rea_review_gate_mode',
    'g3_review',
    'g1_spec',
  ],
  ['pre-push husky template', huskyHookContent, '_rea_review_gate_mode', 'g3_review', 'g1_spec'],
  [
    'templates/pre-push.local-first.sh',
    () => read('templates/pre-push.local-first.sh'),
    '_rea_review_gate_mode',
    'g3_review',
    'g1_spec',
  ],
];

describe.each(COPIES)('gate-mode parser: %s', (_label, source, fn, key, sibling) => {
  it.each(MATRIX)('%s', (_case, policy, expected) => {
    const body = extractFunction(source(), fn);
    // Without a mode of its own, the review gate falls back to local_review.
    // Set that to off, so `off` here means: nothing was read as this gate's mode.
    const fallback =
      fn === '_rea_review_gate_mode' ? 'review:\n  local_review:\n    mode: off\n' : '';
    expect(runMode(body, fn, fallback + fill(policy, key, sibling), key)).toBe(expected);
  });

  it.skipIf(process.getuid?.() === 0)('a policy that cannot be read counts as enforce', () => {
    const policy = path.join(root, '.rea', 'policy.yaml');
    fs.writeFileSync(policy, '');
    fs.chmodSync(policy, 0o200);
    try {
      expect(runMode(extractFunction(source(), fn), fn, '', key)).toBe('enforce');
    } finally {
      fs.chmodSync(policy, 0o600);
    }
  });
});

describe.each([
  ['fallback', fallbackHookContent],
  ['husky', huskyHookContent],
  ['local-first', (): string => read('templates/pre-push.local-first.sh')],
])('gate-mode parser: %s review gate without any mode', (_label, source) => {
  it.each([
    ['no review key', 'version: "1"\n'],
    ['empty policy', ''],
    ['local_review without a mode', 'review:\n  local_review:\n    max_age_seconds: 60\n'],
    ['mode only in a sibling', 'review: { other: { mode: off } }\n'],
    [
      'artifact_gates only in a comment or nested',
      '# artifact_gates:\n#   g1_spec:\nx:\n  artifact_gates:\n    g1_spec: {}\n',
    ],
    ['artifact_gates nested in an indented file', '  x:\n    artifact_gates:\n      g1_spec: {}\n'],
    [
      'artifact_gates nested in a JSON file',
      '{\n  "x": {\n    "artifact_gates": { "g1_spec": {} }\n  }\n}\n',
    ],
    ['empty artifact_gates', 'artifact_gates:\nversion: "1"\n'],
  ])('%s counts as enforce, like the CLI', (_case, policy) => {
    const body = extractFunction(source(), '_rea_review_gate_mode');
    expect(runMode(body, '_rea_review_gate_mode', policy)).toBe('enforce');
  });

  it.each([
    ['another gate', 'artifact_gates:\n  g1_spec:\n    mode: enforce\n'],
    ['another gate on one line', 'artifact_gates: { g2_verify: { mode: enforce } }\n'],
    ['an anchor', 'artifact_gates: &g { g1_spec: { mode: enforce } }\n'],
    ['a tag and an anchor', 'artifact_gates: !!map &g { g1_spec: { mode: enforce } }\n'],
    ['an anchored block', 'artifact_gates: &g\n  g1_spec: &h\n    mode: enforce\n'],
    [
      'an indented file',
      '# c\n  version: "1"\n  artifact_gates:\n    g1_spec:\n      mode: enforce\n',
    ],
    ['an indented file on one line', '  artifact_gates: { g1_spec: { mode: enforce } }\n'],
    ['a document marker', '---\nartifact_gates:\n  g1_spec: {}\n'],
    [
      'a JSON file',
      '{\n  "version": "1",\n  "artifact_gates": {\n    "g1_spec": { "mode": "enforce" }\n  }\n}\n',
    ],
    ['a one-line root map', '{ version: "1", artifact_gates: { g1_spec: { mode: enforce } } }\n'],
    ['g3_review without a mode', 'artifact_gates:\n  g3_review: {}\n'],
  ])('artifact_gates with %s counts as off, like the CLI', (_case, policy) => {
    const body = extractFunction(source(), '_rea_review_gate_mode');
    expect(runMode(body, '_rea_review_gate_mode', policy)).toBe('off');
  });
});

describe.each([
  ['fallback', fallbackHookContent],
  ['husky', huskyHookContent],
  ['local-first', (): string => read('templates/pre-push.local-first.sh')],
])('gate-mode parser: %s legacy off next to an alias', (_label, source) => {
  const OFF = 'review:\n  local_review:\n    mode: off\n';
  it.each([
    ['alias elsewhere in review', `x: &p [a]\n${OFF}  exclude_paths: *p\n`, 'off'],
    [
      'alias after artifact_gates',
      `artifact_gates:\n  g1_spec:\n    mode: off\nx: *p\n${OFF}`,
      'off',
    ],
    ['aliased artifact_gates', `${OFF}artifact_gates: *g\n`, 'enforce'],
    [
      'aliased sibling gate',
      `artifact_gates:\n  g1_spec: &g { mode: off }\n  g2_verify: *g\n${OFF}`,
      'off',
    ],
    ['aliased g3_review', `artifact_gates:\n  g3_review: *g\n${OFF}`, 'enforce'],
    ['merged policy', `<<: *base\n${OFF}`, 'enforce'],
  ])('%s', (_case, policy, expected) => {
    const body = extractFunction(source(), '_rea_review_gate_mode');
    expect(runMode(body, '_rea_review_gate_mode', policy)).toBe(expected);
  });
});

describe('gate-mode parser: review-gate precedence on one line', () => {
  const run = (policy: string): string =>
    runMode(
      extractFunction(fallbackHookContent(), '_rea_review_gate_mode'),
      '_rea_review_gate_mode',
      policy,
    );
  it.each([
    [
      'g3 enforce, legacy off',
      '{ artifact_gates: { g3_review: { mode: enforce } }, review: { local_review: { mode: off } } }',
      'enforce',
    ],
    [
      'g3 off, legacy enforced',
      '{ review: { local_review: { mode: enforced } }, artifact_gates: { g3_review: { mode: off } } }',
      'off',
    ],
    [
      'g3 without a mode falls to legacy',
      '{ artifact_gates: { g3_review: {} }, review: { local_review: { mode: enforced } } }',
      'enforce',
    ],
    [
      'unrecognised g3 value',
      'artifact_gates: { g3_review: { mode: maybe }, g1_spec: { mode: off } }',
      'enforce',
    ],
    [
      'legacy off with a sibling gate',
      'review: { local_review: { mode: off }, other: { mode: enforce } }',
      'off',
    ],
    [
      'legacy with a later sibling off',
      'review: { local_review: { mode: enforced }, other: { mode: off } }',
      'enforce',
    ],
  ])('%s', (_label, policy, expected) => {
    expect(run(`${policy}\n`)).toBe(expected);
  });
});
