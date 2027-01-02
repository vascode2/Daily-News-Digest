#!/usr/bin/env node
/**
 * review.js — Apply the same quality checks as the summarizer before publishing.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { hasUsableTranscript, summaryQualityIssue } from './digest-quality.js';

const tmpDir = fileURLToPath(new URL('../tmp/', import.meta.url));
const summariesFile = findLatestSummaries(tmpDir);
if (!summariesFile) {
  console.error('No summaries file found. Run the summarizer first.');
  process.exit(1);
}

const key = path.basename(summariesFile).replace(/^summaries-/, '').replace(/\.md$/, '');
const reportFile = path.join(tmpDir, `review-report-${key}.json`);
const rawFile = path.join(tmpDir, `raw-${key}.json`);
const content = fs.readFileSync(summariesFile, 'utf8');
const rawItems = fs.existsSync(rawFile) ? JSON.parse(fs.readFileSync(rawFile, 'utf8')) : [];
const rawByVideoId = new Map(rawItems.map(item => [item.videoId, item]));
const issues = [];
const seenInsights = new Set();
const blocks = content.split(/\n---[ \t]*\n/).filter(block => /^##\s+\[/m.test(block));

console.log(`Reviewing ${path.basename(summariesFile)}`);
for (const block of blocks) {
  const heading = block.match(/^## \[([^\n]+)\]\(https:\/\/www\.youtube\.com\/watch\?v=([\w-]+)\)/m);
  const title = heading?.[1];
  const videoId = heading?.[2];
  const raw = rawByVideoId.get(videoId);
  const issue = summaryQualityIssue(block, raw || { videoId }, seenInsights);
  if (issue) {
    issues.push({ level: 'ERROR', video: title, check: 'insufficient_summary', detail: issue });
    continue;
  }

  const timeline = block.split('**주요 타임라인**')[1];
  const times = [...timeline.matchAll(/^[ \t]*-[ \t]+\[[\d:]+\]\([^\n]*[?&]t=(\d+)\)/gm)].map(match => Number(match[1]));
  if (times.some((time, i) => i > 0 && time < times[i - 1])) {
    issues.push({ level: 'WARNING', video: title, check: 'timeline_order', detail: 'Timeline timestamps are not ascending' });
  }
  if (hasUsableTranscript(raw || {})) {
    const segmentTimes = raw.transcriptSegments.map(({ start }) => start.split(':').reduce((time, part) => time * 60 + Number(part), 0));
    if (times.some(time => !segmentTimes.some(start => Math.abs(start - time) <= 120))) {
      issues.push({ level: 'WARNING', video: title, check: 'timeline_alignment', detail: 'Timeline timestamps do not align with captions' });
    }
  }
}

if (blocks.length === 0 && !/^## 시장 브리핑$/m.test(content)) {
  issues.push({ level: 'WARNING', check: 'no_videos', detail: 'No video summaries met the publication standard' });
} else if (blocks.length > 0 && !/^###\s+📺\s+/m.test(content)) {
  issues.push({ level: 'ERROR', check: 'structure', detail: 'Missing channel heading' });
}

const errors = issues.filter(issue => issue.level === 'ERROR');
const warnings = issues.length - errors.length;
fs.writeFileSync(reportFile, JSON.stringify({ key, totalIssues: issues.length, errors: errors.length, warnings, autoFixed: 0, issues }, null, 2));
console.log(`Review: ${errors.length} errors, ${warnings} warnings`);
for (const { level, video, detail } of issues) console.log(`${level}${video ? ` — ${video}` : ''}: ${detail}`);
if (errors.length) process.exitCode = 1;

function findLatestSummaries(dir) {
  if (!fs.existsSync(dir)) return null;
  let latest = null;
  let newest = -Infinity;
  for (const file of fs.readdirSync(dir)) {
    if (!/^summaries-.*\.md$/.test(file)) continue;
    const fullPath = path.join(dir, file);
    const { mtimeMs } = fs.statSync(fullPath);
    if (mtimeMs > newest) {
      newest = mtimeMs;
      latest = fullPath;
    }
  }
  return latest;
}
