#!/usr/bin/env node
/**
 * notion-republish.js — Recreate Notion pages for a date range from the
 * committed output/*.md files, without re-collecting or re-summarizing.
 *
 * Daily pages are titled by the publication date, so page D is built from the
 * digest that ran the day before: output/<D-1>.md.
 *
 * Usage: node scripts/notion-republish.js --first 2026-12-06 --last 2026-12-16
 * Requires NOTION_TOKEN and NOTION_PAGE_ID.
 */

import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};

const first = arg('--first');
const last = arg('--last');
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
if (!isoDate.test(first || '') || !isoDate.test(last || '')) {
  console.error('Usage: node scripts/notion-republish.js --first YYYY-MM-DD --last YYYY-MM-DD');
  process.exit(1);
}

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });

let failures = 0;
for (let page = first; page <= last; page = addDays(page, 1)) {
  const src = addDays(page, -1);
  const file = path.join(ROOT, 'output', `${src}.md`);
  if (!fs.existsSync(file)) {
    console.error(`❌ ${page}: output/${src}.md not found, nothing to publish`);
    failures++;
    continue;
  }
  fs.copyFileSync(file, path.join(ROOT, 'tmp', `summaries-${src}.md`));
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'publish.js')], {
    stdio: 'inherit',
    env: { ...process.env, DIGEST_TITLE_DATE: page, DIGEST_STRICT_NOTION: 'true' }
  });
  if (res.status !== 0) {
    console.error(`❌ ${page}: publish failed`);
    failures++;
  }
}

console.log(failures === 0 ? '\n✅ Republish complete' : `\n❌ ${failures} page(s) failed`);
process.exit(failures === 0 ? 0 : 1);
