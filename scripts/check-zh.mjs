#!/usr/bin/env node
// Fails when any source file still contains traditional Chinese.
// The project is simplified-only: UI copy, prompts, docs, tests and comments.
// Usage: node scripts/check-zh.mjs   (also wired as `npm run check:zh`)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRAD = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'trad-chars.json'), 'utf8')));
const SKIP_DIRS = new Set(['.git', 'data', 'node_modules', '.workbuddy', 'desktop']);
const EXTS = new Set(['.js', '.mjs', '.cjs', '.css', '.html', '.md', '.json', '.cmd', '.bat', '.txt', '.yml', '.yaml']);
const SKIP_FILES = new Set(['hub.db', 'hub.db-shm', 'hub.db-wal', 'trad-chars.json']);

const hits = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.tmp')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full);
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (!EXTS.has(ext) || SKIP_FILES.has(entry.name)) continue;
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const found = [...lines[i]].filter((c) => TRAD.has(c));
      if (found.length) hits.push({ file: path.relative(ROOT, full), line: i + 1, chars: [...new Set(found)].join(''), text: lines[i].trim().slice(0, 100) });
    }
  }
}

walk(ROOT);

if (!hits.length) {
  console.log('✓ 没有繁体字残留（全项目简体）');
  process.exit(0);
}

console.error(`✗ 发现 ${hits.length} 行含繁体字：\n`);
const byFile = new Map();
for (const h of hits) byFile.set(h.file, (byFile.get(h.file) || 0) + 1);
for (const [file, n] of [...byFile].sort((a, b) => b[1] - a[1])) console.error(`  ${file}（${n} 行）`);
console.error('\n前 10 行明细：');
for (const h of hits.slice(0, 10)) console.error(`  ${h.file}:${h.line}  [${h.chars}]  ${h.text}`);
console.error('\n修复方式：把繁体字改成简体（可用 opencc t2s，或手工替换）。');
process.exit(1);
