#!/usr/bin/env node
/**
 * Generates the agent-ready documentation entry points:
 *
 *   - llms.txt       curated index (llmstxt.org style) for LLM context
 *   - llms-full.txt  concatenation of all app-relevant docs for one-shot ingestion
 *
 * Both files are derived artifacts. README.md, roadmap.md and every docs/*.md
 * carry YAML frontmatter (title, description, group, order, full) that drives
 * this generator; the docs/ directory is scanned dynamically, so a new doc
 * page is picked up automatically once it has frontmatter.
 * Run `node scripts/gen-llms.mjs` to regenerate, `--check` to verify
 * freshness (used by tests/unit/agent-docs.test.ts and CI).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const GROUP_ORDER = [
  'Getting Started',
  'Core Concepts',
  'Adapters',
  'expresto Integration',
  'Testing',
  'Repository',
];

/** Sources: fixed root files plus a dynamic scan of docs/ (sorted). */
function sourceFiles() {
  const files = ['README.md', 'roadmap.md'];
  const docsDir = path.join(repoRoot, 'docs');
  for (const name of fs.readdirSync(docsDir).filter(n => n.endsWith('.md')).sort()) {
    files.push(`docs/${name}`);
  }
  return files;
}

/**
 * Minimal frontmatter parser: a leading `---` block of `key: value` pairs.
 * Values are plain single-line scalars; no nesting, no lists.
 */
export function parseFrontmatter(raw, file) {
  if (!raw.startsWith('---\n')) {
    throw new Error(`${file}: missing YAML frontmatter (--- block at top)`);
  }
  const end = raw.indexOf('\n---\n', 3);
  if (end === -1) {
    throw new Error(`${file}: unterminated frontmatter block`);
  }
  const meta = {};
  for (const line of raw.slice(4, end).split('\n')) {
    if (line.trim() === '') continue;
    const idx = line.indexOf(':');
    if (idx === -1) {
      throw new Error(`${file}: bad frontmatter line: ${line}`);
    }
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  const body = raw.slice(end + 5).replace(/^\n/, '');
  return { meta, body };
}

function loadEntries() {
  const entries = [];
  for (const rel of sourceFiles()) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`doc source missing: ${rel}`);
    }
    const { meta, body } = parseFrontmatter(fs.readFileSync(abs, 'utf8'), rel);
    for (const key of ['title', 'description', 'group', 'order', 'full']) {
      if (meta[key] === undefined) {
        throw new Error(`${rel}: frontmatter missing '${key}'`);
      }
    }
    if (!GROUP_ORDER.includes(meta.group)) {
      throw new Error(`${rel}: unknown group '${meta.group}' (known: ${GROUP_ORDER.join(', ')})`);
    }
    if (meta.full !== 'true' && meta.full !== 'false') {
      throw new Error(`${rel}: full must be true or false`);
    }
    entries.push({
      rel,
      title: meta.title,
      description: meta.description,
      group: meta.group,
      order: Number(meta.order),
      full: meta.full === 'true',
      body,
    });
  }

  const seen = new Set();
  for (const e of entries) {
    const key = `${e.group}#${e.order}`;
    if (seen.has(key)) throw new Error(`duplicate group/order: ${key} (${e.rel})`);
    seen.add(key);
  }
  return entries.sort(
    (a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || a.order - b.order
  );
}

function pkgMeta() {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  return { version: pkg.version, engines: pkg.engines?.node ?? 'unknown' };
}

export function renderLlmsTxt(entries) {
  const pkg = pkgMeta();
  const lines = [];
  lines.push('# expresto-db-connector');
  lines.push('');
  lines.push(
    '> JDBC-style standardized relational database connector for Node.js: one stable execute contract on top of each vendor driver. Named binds with strictness checks before every roundtrip, unified error family, capability model, event hooks, batching, TLS. Adapters: Oracle (P2, reference), MariaDB (P3); PostgreSQL follows in P4. No vendor driver is ever hidden - vendorOptions pass through.'
  );
  lines.push('');
  lines.push(
    `- Package version: ${pkg.version} - NOT yet published on npm; consume from the git repository until the first release`
  );
  lines.push('- Install: `npm install github:Lollipop-Apps/expresto-db-connector` (until first npm release)');
  lines.push(`- Requires: Node.js >= ${pkg.engines.replace('>=', '').trim()}`);
  lines.push(
    '- Public API entry: `expresto-db-connector` (CJS + ESM, types included). The expresto plugin subpath is phase RP, see docs/expresto-plugin.md'
  );
  lines.push(
    '- Full docs in one file: [llms-full.txt](llms-full.txt) - every app-relevant page concatenated, ideal for a single context load'
  );
  lines.push('- Working on this repo itself: start with [AGENTS.md](AGENTS.md)');
  lines.push('- Tests run green WITHOUT any database; integration suites skip cleanly until DBCONN_* env vars are set (docs/testing.md)');
  lines.push('');
  lines.push('## Documentation');
  lines.push('');
  for (const group of GROUP_ORDER) {
    const inGroup = entries.filter(e => e.group === group);
    if (inGroup.length === 0) continue;
    lines.push(`### ${group}`);
    lines.push('');
    for (const e of inGroup) {
      lines.push(`- [${e.title}](${e.rel}): ${e.description}`);
    }
    lines.push('');
  }
  lines.push('## Optional (MCP, etc.)');
  lines.push('');
  lines.push('- None. All supported surface is documented in the pages above.');
  lines.push('');
  return lines.join('\n');
}

export function renderLlmsFull(entries) {
  const full = entries.filter(e => e.full);
  const lines = [];
  lines.push('# expresto-db-connector - full documentation for AI agents');
  lines.push('');
  lines.push(
    `This file is generated by scripts/gen-llms.mjs from ${full.length} documentation pages. Do not edit it by hand; edit the sources and regenerate.`
  );
  lines.push('');
  lines.push('## Table of contents');
  lines.push('');
  for (const e of full) {
    lines.push(`- ${e.title} (${e.rel})`);
  }
  lines.push('');
  for (const e of full) {
    lines.push('\n---\n');
    lines.push(`<!-- source: ${e.rel} -->`);
    lines.push('');
    lines.push(e.body.trimEnd());
  }
  return `${lines.join('\n')}\n`;
}

function main() {
  const check = process.argv.includes('--check');
  const entries = loadEntries();
  const outputs = {
    'llms.txt': renderLlmsTxt(entries),
    'llms-full.txt': renderLlmsFull(entries),
  };
  let stale = [];
  for (const [name, content] of Object.entries(outputs)) {
    const abs = path.join(repoRoot, name);
    const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
    if (current !== content) {
      if (check) {
        stale.push(name);
      } else {
        fs.writeFileSync(abs, content);
        console.log(`wrote ${name} (${content.length} bytes)`);
      }
    } else if (!check) {
      console.log(`${name} already up to date`);
    }
  }
  if (check && stale.length > 0) {
    console.error(`stale (run 'node scripts/gen-llms.mjs'): ${stale.join(', ')}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
