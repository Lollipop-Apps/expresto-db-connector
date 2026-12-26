import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Agent-ready docs gates:
 *  1. llms.txt / llms-full.txt are never stale relative to their sources.
 *  2. Every doc page carries the frontmatter the generator depends on.
 *  3. Relative markdown links inside README/AGENTS/roadmap/docs resolve.
 */

const repoRoot = path.resolve(__dirname, '../..');

function markdownFiles(): string[] {
  const files = ['README.md', 'AGENTS.md', 'roadmap.md'];
  const docsDir = path.join(repoRoot, 'docs');
  for (const name of fs.readdirSync(docsDir)) {
    if (name.endsWith('.md')) files.push(`docs/${name}`);
  }
  return files;
}

describe('agent-ready docs', () => {
  it('llms.txt and llms-full.txt are up to date (run: npm run docs:llms)', () => {
    try {
      execFileSync(process.execPath, ['scripts/gen-llms.mjs', '--check'], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 30_000,
      });
    } catch (err) {
      const out = (err as { stderr?: string; stdout?: string }).stderr ?? '';
      expect.fail(`generated docs are stale:\n${out}\nRun 'npm run docs:llms' and commit the result.`);
    }
  });

  it('every doc page has generator frontmatter', () => {
    const missing: string[] = [];
    for (const rel of markdownFiles()) {
      if (!rel.startsWith('docs/')) continue;
      const raw = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      if (!raw.startsWith('---\n')) {
        missing.push(rel);
        continue;
      }
      const end = raw.indexOf('\n---\n', 3);
      const fm = end === -1 ? '' : raw.slice(0, end);
      for (const key of ['title:', 'description:', 'group:', 'order:', 'full:']) {
        if (!fm.includes(`\n${key} `)) missing.push(`${rel} (missing ${key})`);
      }
    }
    expect(missing, `pages lacking frontmatter: ${missing.join(', ')}`).toEqual([]);
  });

  it('relative markdown links resolve', () => {
    const broken: string[] = [];
    for (const rel of markdownFiles()) {
      const raw = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      const linkRe = /\]\(([^)\s#]+)(?:#[^)]*)?\)/g;
      let match: RegExpExecArray | null;
      while ((match = linkRe.exec(raw)) !== null) {
        const target = match[1]!;
        if (/^(https?:|mailto:|data:)/.test(target)) continue;
        const resolved = path.resolve(path.dirname(path.join(repoRoot, rel)), target);
        if (!fs.existsSync(resolved)) {
          broken.push(`${rel} -> ${target}`);
        }
      }
    }
    expect(broken, `broken relative links:\n${broken.join('\n')}`).toEqual([]);
  });
});
