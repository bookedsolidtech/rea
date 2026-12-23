/**
 * TOFU trust is keyed by server name, so a duplicate name let a trusted entry
 * admit a changed one. The loader's refusal is covered in `loader.test.ts`;
 * this file covers the gate refusing on its own.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { duplicateServerNames } from './loader.js';
import { applyTofuGate } from './tofu-gate.js';
import type { RegistryServer } from './types.js';

function server(name: string, overrides: Partial<RegistryServer> = {}): RegistryServer {
  return { name, command: 'node', args: [`${name}.js`], env: {}, enabled: true, ...overrides };
}

describe('duplicate server names', () => {
  let baseDir: string;

  beforeEach(async () => {
    baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rea-dup-names-'));
    await fs.mkdir(path.join(baseDir, '.rea'), { recursive: true });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  it('lists each repeated name once', () => {
    const names = ['a', 'b', 'a', 'c', 'a', 'b'].map((name) => ({ name }));
    expect(duplicateServerNames(names)).toEqual(['a', 'b']);
    expect(duplicateServerNames([{ name: 'a' }, { name: 'b' }])).toEqual([]);
  });

  it.each(['trusted first', 'changed first'])(
    'refuses duplicate names without touching the store or audit log (%s)',
    async (order) => {
      const trusted = server('mock');
      await applyTofuGate(baseDir, [trusted]);
      const storePath = path.join(baseDir, '.rea', 'fingerprints.json');
      const auditPath = path.join(baseDir, '.rea', 'audit.jsonl');
      const storeBefore = await fs.readFile(storePath, 'utf8');
      const auditBefore = await fs.readFile(auditPath, 'utf8');

      const changed = server('mock', { args: ['changed.js'] });
      const servers = order === 'trusted first' ? [trusted, changed] : [changed, trusted];
      await expect(applyTofuGate(baseDir, servers)).rejects.toThrow(
        /duplicate server name\(s\) in registry: mock/,
      );
      expect(await fs.readFile(storePath, 'utf8')).toBe(storeBefore);
      expect(await fs.readFile(auditPath, 'utf8')).toBe(auditBefore);
    },
  );
});
