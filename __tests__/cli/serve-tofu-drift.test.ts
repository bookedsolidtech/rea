/**
 * End to end: `rea serve` as a real child process, with a registry entry that
 * drifted after it was trusted. The MCP client must learn that the server was
 * blocked and how to recover, and the printed command must actually recover.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';

const CLI = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'dist',
  'cli',
  'index.js',
);

const POLICY = `version: "1"
profile: "minimal"
installed_by: "tester"
installed_at: "2026-01-01T00:00:00Z"
autonomy_level: L1
max_autonomy_level: L2
promotion_requires_human_approval: true
block_ai_attribution: true
blocked_paths: []
notification_channel: ""
review:
  codex_required: false
`;

interface Health {
  gateway: { halt: boolean };
  downstreams: Array<{ name: string }>;
  blocked_servers: Array<{ name: string; reason: string; remediation: string }>;
  summary: { registered: number; blocked: number };
}

describe('rea serve — TOFU drift over MCP', () => {
  let dir: string;

  beforeEach(() => {
    if (!fs.existsSync(CLI)) throw new Error(`${CLI} not found — run \`pnpm build\` first`);
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rea-serve-drift-')));
    fs.mkdirSync(path.join(dir, '.rea'));
    fs.writeFileSync(path.join(dir, '.rea', 'policy.yaml'), POLICY);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeRegistry(arg: string): void {
    const entry = (name: string, enabled: boolean): string =>
      `  - name: ${name}\n    command: ${JSON.stringify(process.execPath)}\n` +
      `    args: ["-e", "process.exit(0)", "${arg}"]\n` +
      `    env: { MARKER_ENV: "marker-env-value" }\n    enabled: ${enabled}\n`;
    fs.writeFileSync(
      path.join(dir, '.rea', 'registry.yaml'),
      `version: "1"\nservers:\n${entry('notes', true)}${entry('dormant', false)}`,
    );
  }

  function rea(...args: string[]): void {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  }

  async function queryServe() {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'serve'],
      cwd: dir,
      env: getDefaultEnvironment(),
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    const client = new Client({ name: 'test', version: '0' }, { capabilities: {} });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const result = (await client.callTool({ name: '__rea__health', arguments: {} })) as {
        content: Array<{ text: string }>;
      };
      const text = result.content[0]!.text;
      return {
        instructions: client.getInstructions(),
        description: tools.find((t) => t.name === '__rea__health')!.description!,
        text,
        health: JSON.parse(text) as Health,
        stderr,
      };
    } finally {
      await client.close();
    }
  }

  it('names the blocked server and a command that recovers it, even under HALT', async () => {
    writeRegistry('trusted');
    rea('tofu', 'accept', 'notes', '--reason', 'baseline');
    rea('tofu', 'accept', 'dormant', '--reason', 'baseline');
    writeRegistry('marker-arg-value');
    fs.writeFileSync(path.join(dir, '.rea', 'HALT'), 'frozen for test');

    const blocked = await queryServe();
    expect(blocked.health.gateway.halt).toBe(true);
    expect(blocked.health.downstreams).toEqual([]);
    expect(blocked.health.summary).toMatchObject({ registered: 0, blocked: 1 });
    // `dormant` drifted too, but it is disabled, so it is not an outage.
    expect(blocked.health.blocked_servers.map((b) => b.name)).toEqual(['notes']);
    expect(blocked.health.blocked_servers[0]!.reason).toBe('fingerprint_drift');
    const command = /`rea (tofu accept notes) --reason "<why>"`/.exec(
      blocked.health.blocked_servers[0]!.remediation,
    );
    expect(command).not.toBeNull();
    expect(blocked.instructions).toContain('"notes"');
    expect(blocked.description).toContain('"notes"');
    expect(blocked.stderr).toContain('blocked by TOFU fingerprint drift');

    // Registry config and fingerprints stay off the wire.
    const wire = [blocked.text, blocked.instructions, blocked.description].join('\n');
    expect(wire).not.toMatch(/marker-arg-value|marker-env-value|MARKER_ENV/);
    expect(wire).not.toContain(process.execPath);
    expect(wire).not.toMatch(/[0-9a-f]{12}/);

    fs.rmSync(path.join(dir, '.rea', 'HALT'));
    rea(...command![1]!.split(' '), '--reason', 'reviewed');
    const recovered = await queryServe();
    expect(recovered.health.blocked_servers).toEqual([]);
    expect(recovered.health.summary).toMatchObject({ registered: 1, blocked: 0 });
    expect(recovered.instructions).toBeUndefined();
    expect(recovered.description).not.toContain('WARNING');
  }, 60_000);
});
