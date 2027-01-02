#!/usr/bin/env node
/**
 * publish.js — Save the latest summaries from tmp/ to output/ and Notion
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  updateParentPageTitle,
  createDigestPage,
  markdownToNotionBlocks
} from './notion.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const tmpDir = path.join(ROOT, 'tmp');
const outputDir = path.join(ROOT, 'output');

const summariesFile = findLatestSummaries(tmpDir);
if (!summariesFile) {
  console.error(`❌ No summaries-*.md found in ${tmpDir}`);
  process.exit(1);
}

const key = path.basename(summariesFile).replace(/^summaries-/, '').replace(/\.md$/, '');
const reportFile = path.join(tmpDir, `review-report-${key}.json`);
const rawFile = path.join(tmpDir, `raw-${key}.json`);
const outputFile = path.join(outputDir, `${key}.md`);

const isRange = key.includes('_to_');
const isChannel = key.startsWith('channel-');
let startStr, endStr, channelHandle;
if (isChannel) {
  // key format: channel-{handle}-YYYY-MM-DD
  const m = key.match(/^channel-(.+)-(\d{4}-\d{2}-\d{2})$/);
  if (m) { channelHandle = m[1]; endStr = startStr = m[2]; }
  else { endStr = startStr = key; }
} else {
  [startStr, endStr] = isRange ? key.split('_to_') : [key, key];
}

fs.mkdirSync(outputDir, { recursive: true });

// Display timestamp in DIGEST_TIMEZONE (set in workflow), or local TZ if unset
const now = new Date();
const displayTz = process.env.DIGEST_TIMEZONE || undefined;
const timeStr = formatGeneratedTime(now, displayTz);
// Daily digests are titled with the publish date (today), not the collected day.
// Backfills override this with the target date so the Notion page matches the
// digest it contains.
const todayStr = now.toLocaleDateString('en-CA', { timeZone: displayTz });
const titleDate = (process.env.DIGEST_TITLE_DATE || '').trim() || todayStr;
const generatedAt = `${todayStr} ${timeStr}`;
const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : {};
const summaries = fs.readFileSync(summariesFile, 'utf8');
const compareMethod = (process.env.DIGEST_COMPARE_METHOD || '').trim();

// New format: channels are h3 with `### 📺 @handle`, videos are h2 with `## [Title](url)`
const briefing = summaries.match(/^시장 브리핑 분석 영상: (\d+)개 \((\d+)채널,/m);
const channelCount = (summaries.match(/^###\s+📺\s+/gm) || []).length + Number(briefing?.[2] || 0);
const videoCount = (summaries.match(/^##\s+\[/gm) || []).length + Number(briefing?.[1] || 0);

// Pipeline stats: collected, accepted, excluded, and review warnings.
let collectedCount = 0;
let collectedChannels = 0;
if (fs.existsSync(rawFile)) {
  try {
    const raw = JSON.parse(fs.readFileSync(rawFile, 'utf8'));
    if (Array.isArray(raw)) {
      collectedCount = raw.length;
      collectedChannels = new Set(raw.map(v => v.channel || v.channelName).filter(Boolean)).size;
    }
  } catch { /* ignore raw read errors */ }
}
const reviewErrors = report.errors || 0;
const reviewWarnings = report.warnings || 0;
if ((fs.existsSync(rawFile) && !fs.existsSync(reportFile)) || reviewErrors > 0 || (collectedCount > 0 && videoCount === 0)) {
  console.error(reviewErrors > 0
    ? `Not publishing: review reported ${reviewErrors} errors.`
    : collectedCount > 0 && videoCount === 0
      ? 'Not publishing: no collected video produced a usable summary.'
      : 'Not publishing: review report is missing.');
  process.exit(1);
}

const statsParts = [];
if (collectedCount) statsParts.push(`수집: ${collectedCount}개${collectedChannels ? ` (${collectedChannels}채널)` : ''}`);
statsParts.push(`요약 성공: ${videoCount}개`);
const dropped = Math.max(0, collectedCount - videoCount);
if (dropped) statsParts.push(`품질 기준 미달로 제외: ${dropped}개`);
if (reviewWarnings) statsParts.push(`경고: ${reviewWarnings}건`);
const statsLine = statsParts.length ? `\n> ${statsParts.join(' | ')}` : '';

const titleHeading = isChannel
  ? `# 📺 Channel News Digest — @${channelHandle} (${formatDateKo(endStr)})`
  : isRange
    ? `# 📰 Weekly News Digest — ${formatDateKo(startStr)} ~ ${formatDateKo(endStr)}`
    : `# 📰 News Digest — ${formatDateKo(titleDate)}`;

const header = `${titleHeading}

> 생성: ${generatedAt} | 채널: ${channelCount}개 | 영상: ${videoCount}개${statsLine}
${compareMethod ? `> 비교 방식: ${compareMethod}\n` : ''}

---
`;

// Strip any pre-existing top-level title, ALL leading quote/stats lines (publish
// can be re-run on the same output file, so multiple '> 생성: ...' lines may have
// accumulated), and any opening divider.
let stripped = summaries.replace(/^#\s+[^\n]*\n+/, '');
// Remove leading quote-block / divider lines repeatedly until none remain.
while (/^>\s+[^\n]*\n+/.test(stripped) || /^---\s*\n+/.test(stripped) || /^\s*\n/.test(stripped)) {
  stripped = stripped
    .replace(/^>\s+[^\n]*\n+/, '')
    .replace(/^---\s*\n+/, '')
    .replace(/^\s*\n/, '');
}
const finalContent = header + stripped;
fs.writeFileSync(outputFile, finalContent);
console.log(`✅ Saved: ${outputFile}`);

const notionToken = process.env.NOTION_TOKEN;
const notionPageId = process.env.NOTION_PAGE_ID;
const notionRootTitle = process.env.NOTION_ROOT_TITLE || 'News Digest';
const skipNotion = process.env.DIGEST_SKIP_NOTION === 'true';

let notionUrl = videoCount === 0
  ? 'SKIPPED (empty digest: 0 videos)'
  : 'SKIPPED (no NOTION_TOKEN/NOTION_PAGE_ID set)';

let notionFailed = false;
let notionPublished = false;

if (videoCount === 0) {
  console.log('📝 Notion skipped: empty digest has 0 videos');
} else if (skipNotion) {
  notionUrl = 'SKIPPED (DIGEST_SKIP_NOTION=true)';
  console.log('📝 Notion skipped: DIGEST_SKIP_NOTION=true');
} else if (notionToken && notionPageId) {
  console.log('📝 Publishing to Notion...');
  try {
    await updateParentPageTitle(notionPageId, notionRootTitle, notionToken);

    const blocks = markdownToNotionBlocks(finalContent);
    console.log(`   Converted to ${blocks.length} Notion blocks`);

    const notionTitle = isChannel
      ? `📺 Channel News Digest: @${channelHandle} (${endStr})`
      : isRange
        ? `📰 Weekly News Digest ${startStr} ~ ${endStr}`
        : `📰 ${titleDate}`;

    // Add-only: always create a new page at the top. Never archive or replace
    // an existing page, even when the title matches; a re-run adds another
    // summary instead of deleting the previous one.
    const createdPage = await createDigestPage({
      parentPageId: notionPageId,
      title: notionTitle,
      blocks,
      position: { type: 'page_start' },
      token: notionToken
    });

    notionUrl = createdPage.url;
    notionPublished = true;
    console.log(`   ✅ Notion: ${notionUrl}`);
  } catch (err) {
    console.error(`   ❌ Notion failed: ${err.message}`);
    notionUrl = `FAILED: ${err.message.slice(0, 100)}`;
    notionFailed = true;
  }
}

if (fs.existsSync(tmpDir)) {
  fs.readdirSync(tmpDir)
    .filter(f => f.includes(key) && !f.startsWith('notify-'))
    .forEach(f => fs.unlinkSync(path.join(tmpDir, f)));
  console.log('🧹 Cleaned tmp files');
}

console.log(`
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✅ ${isRange ? 'Weekly digest' : 'Digest'} complete!
📄 File:    output/${key}.md
📊 Stats:   채널 ${channelCount}개 | 영상 ${videoCount}개 | 오류 ${report.errors || 0}건
📝 Notion:  ${notionUrl}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);

// Opt-in (the republish script sets it): scheduled workflows commit output/ after
// this step, so a Notion outage must not fail them by default.
// Strict means a Notion page must exist afterwards: a skip (empty digest, missing credentials,
// DIGEST_SKIP_NOTION) fails too, not only a request that threw.
if (!notionPublished && process.env.DIGEST_STRICT_NOTION === 'true') process.exit(1);


// ── helpers ──────────────────────────────────────────────────

function findLatestSummaries(dir) {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter(f => f.startsWith('summaries-') && f.endsWith('.md'))
    .map(f => ({ name: f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return files.length > 0 ? path.join(dir, files[0].name) : null;
}

function formatDateKo(dateStr) {
  const [y, m, d] = dateStr.split('-');
  return `${y}.${m}.${d}`;
}

function formatGeneratedTime(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone,
    timeZoneName: 'short'
  }).formatToParts(date);

  const value = type => parts.find(part => part.type === type)?.value || '';
  return `${value('dayPeriod')} ${value('hour')}:${value('minute')} ${value('timeZoneName')}`.trim();
}
