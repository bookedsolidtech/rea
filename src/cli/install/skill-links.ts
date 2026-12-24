/**
 * Symlinks on the way to rea's skill files.
 *
 * `.claude/skills/` is shared with the operator, and linking a skill folder (or
 * the whole directory) to a checkout elsewhere is ordinary there. rea never
 * reads, writes or deletes through such a link, but one link must not fail the
 * run either, so every command skips the files behind it and says so.
 *
 * Only paths under `.claude/skills/` are considered. Hooks, commands, agents
 * and `.husky/` never reach this module: for them a symlink stays a hard
 * refusal in `fs-safe.ts` / `copy.ts`. Those guards also still apply to skill
 * files, so a link that appears after this check is refused, not followed.
 */

import fs from 'node:fs';
import path from 'node:path';

const SKILLS_PREFIX = '.claude/skills/';

export interface SkillLink {
  /** Repo-relative POSIX path of the symlink itself. */
  path: string;
  /** Where the link points, as written in the link. */
  target: string;
  /** Repo-relative paths of the skill files behind (or at) the link. */
  files: string[];
}

/** The first symlink from `root` down to `relPath`, leaf included. */
function firstLink(root: string, relPath: string): { path: string; target: string } | null {
  const parts = relPath.split('/');
  for (let i = 1; i <= parts.length; i += 1) {
    const rel = parts.slice(0, i).join('/');
    const abs = path.join(root, rel);
    try {
      if (!fs.lstatSync(abs).isSymbolicLink()) continue;
    } catch {
      return null; // absent or unreadable: not a link, so the normal path applies
    }
    let target = '<unreadable>';
    try {
      // Control characters could corrupt the terminal this is printed to.
      target = fs.readlinkSync(abs).replace(/[\x00-\x1f\x7f]/g, '?');
    } catch {
      /* informational only */
    }
    return { path: rel, target };
  }
  return null;
}

/**
 * Group the skill files in `relPaths` that sit at or behind a symlink, one
 * entry per link. Paths outside `.claude/skills/` are ignored.
 */
export function findSkillLinks(root: string, relPaths: Iterable<string>): SkillLink[] {
  const byPath = new Map<string, SkillLink>();
  for (const relPath of new Set(relPaths)) {
    if (!relPath.startsWith(SKILLS_PREFIX)) continue;
    const link = firstLink(root, relPath);
    if (link === null) continue;
    const known = byPath.get(link.path);
    if (known !== undefined) known.files.push(relPath);
    else byPath.set(link.path, { ...link, files: [relPath] });
  }
  return [...byPath.values()];
}

/** Every skill file covered by `links`. */
export function linkedSkillFiles(links: readonly SkillLink[]): Set<string> {
  return new Set(links.flatMap((l) => l.files));
}

/** The one warning shown for a link, worded the same by every command. */
export function describeSkillLink(link: SkillLink): string {
  return (
    `${link.path} is a symbolic link to ${link.target} — rea does not read, write or delete ` +
    `through it, so ${link.files.length} skill file(s) are skipped: ${link.files.join(', ')}. ` +
    `To have rea manage them, remove the link and run \`rea upgrade\`.`
  );
}
