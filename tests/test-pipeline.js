#!/usr/bin/env node
/**
 * test-pipeline.js — Validate project setup
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ ${name}: ${err.message}`);
    failed++;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

console.log('🧪 Running setup tests...\n');

console.log('Stage 1: Config files');
test('channels.txt exists', () => {
  assert(fs.existsSync(path.join(ROOT, 'config', 'channels.txt')), 'missing');
});
test('format.md exists', () => {
  assert(fs.existsSync(path.join(ROOT, 'config', 'format.md')), 'missing');
});
test('channels.txt has at least 1 channel', () => {
  const lines = fs.readFileSync(path.join(ROOT, 'config', 'channels.txt'), 'utf8')
    .split('\n').filter(l => l.trim() && !l.startsWith('#'));
  assert(lines.length > 0, 'No channels configured');
});

console.log('\nStage 2: Script files');
for (const script of ['collect.js', 'summarize-gemini.js', 'review.js', 'publish.js']) {
  test(`scripts/${script} exists`, () => {
    assert(fs.existsSync(path.join(ROOT, 'scripts', script)), 'missing');
  });
}

console.log('\nStage 3: Agent guides');
for (const agent of ['collector.md', 'summarizer.md', 'reviewer.md', 'publisher.md']) {
  test(`agents/${agent} exists`, () => {
    assert(fs.existsSync(path.join(ROOT, 'agents', agent)), 'missing');
  });
}

console.log('\nStage 4: External tools');
test('yt-dlp is installed', () => {
  try {
    execSync('yt-dlp --version', { stdio: 'pipe' });
  } catch {
    throw new Error('yt-dlp not found. Install: https://github.com/yt-dlp/yt-dlp/releases');
  }
});

console.log('\nStage 5: Notion sort helpers');
const { dateKey, prefixMoveIsSafe } = await import('../scripts/notion-sort-lib.js');
test('dateKey accepts generated digest titles', () => {
  assert(dateKey('📰 2026-12-10') === '2026-12-10', 'daily');
  assert(dateKey('📰 Weekly News Digest 2026-12-01 ~ 2026-12-07') === '2026-12-07', 'weekly');
  assert(dateKey('📺 Channel News Digest: @abc (2026-12-05)') === '2026-12-05', 'channel');
});
test('dateKey ignores non-digest titles containing a date', () => {
  assert(dateKey('Planning 2026-12-20') === null, 'planning page');
  assert(dateKey('⏳ sort temp') === null, 'temp page');
});
test('prefixMoveIsSafe accepts a clean older prefix', () => {
  const d = ['12-10', '12-09', '12-17', '12-16'].map(date => ({ date }));
  assert(prefixMoveIsSafe(d, 1), 'should be safe');
});
test('prefixMoveIsSafe refuses a mixed prefix', () => {
  const d = ['12-17', '12-10', '12-16', '12-15'].map(date => ({ date }));
  assert(!prefixMoveIsSafe(d, 1), 'should refuse');
});

console.log(`\n${'─'.repeat(40)}`);
console.log(`Tests: ${passed + failed} | ✅ ${passed} passed | ❌ ${failed} failed`);
if (failed > 0) process.exit(1);
else console.log('\n🎉 Setup complete! Try: 어제 거 요약해 줘');
