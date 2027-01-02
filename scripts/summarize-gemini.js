#!/usr/bin/env node
/**
 * summarize-gemini.js — Generate tmp/summaries-*.md from the latest tmp/raw-*.json using Gemini.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initNotifyState, recordFailure, flushNotifyState, finishNotifyState } from './notify-state.js';
import { hasUnresolvedTeaser, hasUsableTranscript, INSUFFICIENT_CONTENT, normalizeHeadingTitle, summaryQualityIssue } from './digest-quality.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const tmpDir = path.join(ROOT, 'tmp');

const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const requestedModel = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
const geminiRequestTimeoutMs = Math.max(30000, parseInt(process.env.GEMINI_REQUEST_TIMEOUT_MS || '180000', 10) || 180000);
const fallbackModels = (process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.7-flash,gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-2.5-flash,gemini-2.5-flash-lite,gemini-2.0-flash')
  .split(',')
  .map(modelName => modelName.trim())
  .filter(Boolean);
const modelsToTry = [...new Set([requestedModel, ...fallbackModels])];

const COPILOT_ENDPOINT = 'https://api.githubcopilot.com';
// Gemini models spend a large share of the budget on reasoning tokens; 2048
// truncates their digest blocks. 8192 leaves room for reasoning + the answer.
const copilotMaxTokens = Math.max(1024, parseInt(process.env.COPILOT_MAX_TOKENS || '8192', 10));

function getCopilotConfig() {
  const token = process.env.COPILOT_API_TOKEN || process.env.GH_TOKEN;
  if (!token) return null;
  const models = (process.env.COPILOT_MODEL || 'gemini-4-hydrogen,gemini-3.8-flash,claude-sonnet-5.5,claude-haiku-5.5')
    .split(',')
    .map(modelName => modelName.trim())
    .filter(Boolean);
  return { token, models };
}

async function callCopilotText(model, prompt, token, requestTimeoutMs) {
  const res = await fetch(`${COPILOT_ENDPOINT}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/json',
      'Copilot-Integration-Id': 'vscode-chat',
      'Editor-Version': 'vscode/1.99.0',
      'Editor-Plugin-Version': 'copilot-chat/1.250.0'
    },
    signal: AbortSignal.timeout(requestTimeoutMs),
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.2,
      top_p: 0.8,
      max_tokens: copilotMaxTokens
    })
  });
  if (!res.ok) {
    const body = await res.text();
    const error = new Error(`Copilot ${model} failed (${res.status}): ${body.slice(0, 1200)}`);
    error.status = res.status;
    error.body = body;
    error.retryAfter = parseFloat(res.headers.get('retry-after') || '0');
    throw error;
  }
  const data = await res.json();
  const choice = data?.choices?.[0];
  const text = choice?.message?.content?.trim();
  if (choice?.finish_reason === 'length') {
    const error = new Error(`Copilot response truncated (finish_reason=length, max_tokens=${copilotMaxTokens}).`);
    error.truncated = true;
    throw error;
  }
  if (!text) throw new Error(`Copilot response did not contain text: ${JSON.stringify(data).slice(0, 1000)}`);
  return text;
}

/**
 * Try the Copilot model chain first (if configured). Each model retries once
 * on 429 with Retry-After; advances to the next model on 404/429/5xx or the
 * unsupported-model 400 variant. Returns null if no provider configured or
 * the whole chain fails.
 */
async function callCopilotTextWithFallback(prompt, timeoutMs, label) {
  const copilot = getCopilotConfig();
  if (!copilot) return null;

  const errors = [];
  for (let modelIndex = 0; modelIndex < copilot.models.length; modelIndex++) {
    const model = copilot.models[modelIndex];
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const text = await callCopilotText(model, prompt, copilot.token, timeoutMs);
        console.log(`Using Copilot model: ${model}`);
        return text;
      } catch (err) {
        errors.push(`${model}: ${err.message}`);
        if (err.status === 429 && attempt === 1) {
          const waitMs = Math.min((err.retryAfter || 8) * 1000, 20000);
          console.warn(`Copilot ${model} rate-limited (429); waiting ${waitMs}ms then retrying.`);
          await new Promise(resolve => setTimeout(resolve, waitMs));
          continue;
        }
        recordFailure(label, {
          model: `copilot/${model}`,
          attempt: modelIndex + 1,
          status: err.status,
          message: err.message
        });
        if (err.truncated) {
          console.warn(`Copilot response truncated for ${model}; trying next model.`);
          break;
        }
        if (err.status === 404 || err.status === 429 || err.status === 413 || err.status >= 500 ||
            (err.status === 400 && /unsupported_api_for_model|model_not_supported|model_deprecated|context_length_exceeded/i.test(err.body || err.message))) {
          console.warn(`Copilot model unavailable, trying next: ${model} (${err.message.slice(0, 160)})`);
          break;
        }
        throw err;
      }
    }
  }
  console.warn(`Copilot chain failed: ${errors.join(' | ')}; falling back to Gemini.`);
  return null;
}

const copilotConfigured = Boolean(getCopilotConfig());
if (!apiKey && !copilotConfigured) {
  console.error('Missing GEMINI_API_KEY or COPILOT_API_TOKEN. Add it as a GitHub Actions secret or local environment variable.');
  process.exit(1);
}

const rawFile = findLatestRaw(tmpDir);
if (!rawFile) {
  console.error(`No raw-*.json file found in ${tmpDir}`);
  process.exit(1);
}

const key = path.basename(rawFile).replace(/^raw-/, '').replace(/\.json$/, '');
const outputFile = path.join(tmpDir, `summaries-${key}.md`);
initNotifyState(key);
const rawJson = fs.readFileSync(rawFile, 'utf8');
const rawItems = JSON.parse(rawJson);
const format = fs.readFileSync(path.join(ROOT, 'config', 'format.md'), 'utf8');
const guidance = fs.readFileSync(path.join(ROOT, 'agents', 'summarizer.md'), 'utf8');

const isChannel = key.startsWith('channel-');
const title = isChannel ? `# Channel News Digest — ${key}` : `# News Digest — ${key}`;

console.log(`Summarizing ${path.basename(rawFile)} with model preference: ${copilotConfigured ? `copilot(${getCopilotConfig().models.join(' -> ')}) -> ` : ''}gemini(${modelsToTry.join(' -> ')})`);

const videoSummaries = [];
const seenInsights = new Set();
const parsedLimit = Number.parseInt(process.env.GEMINI_YOUTUBE_FALLBACK_LIMIT ?? '', 10);
let attemptsLeft = process.env.GEMINI_YOUTUBE_FALLBACK === 'false' || !apiKey
  ? 0
  : Number.isNaN(parsedLimit) ? Infinity : Math.max(0, parsedLimit);

for (const [index, rawVideo] of rawItems.entries()) {
  let video = rawVideo;
  if (!hasUsableTranscript(video)) {
    let notes = [];
    if (attemptsLeft > 0) {
      attemptsLeft--;
      try {
        notes = await callGeminiVideoTimestampsWithFallback(video);
      } catch (err) {
        if (isQuotaError(err)) attemptsLeft = 0;
        console.warn(`Video analysis failed for ${video.videoId}: ${err.message}`);
      }
    }
    if (notes.length < 3) {
      console.warn(`Skipping ${video.videoId}: no usable captions or direct video analysis`);
      continue;
    }
    console.log(`Recovered ${video.videoId} via direct video analysis (${notes.length} notes)`);
    video = { ...video, transcript: '', transcriptSegments: [], geminiTimestampNotes: notes };
  }

  console.log(`Summarizing video ${index + 1}/${rawItems.length}: ${video.title || video.videoId}`);
  const summary = await summarizeVideo(video, index + 1, rawItems.length);
  if (summary) videoSummaries.push({ video, summary });
  flushNotifyState();
}

const marketEntries = videoSummaries.filter(({ video }) => video.marketBriefing);
const regularEntries = videoSummaries.filter(({ video }) => !video.marketBriefing);
const marketTotal = rawItems.filter(video => video.marketBriefing).length;
let marketBriefing = '';
if (marketEntries.length) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      marketBriefing = await summarizeMarket(marketEntries, marketTotal);
      break;
    } catch (err) {
      recordFailure('시장 브리핑', { model: 'all', attempt, message: err.message });
      console.warn(`Market briefing attempt ${attempt} failed: ${err.message}`);
    }
  }
  if (!marketBriefing) {
    finishNotifyState();
    process.exit(1);
  }
}
finishNotifyState();

const marketCoverageFile = path.join(tmpDir, `market-coverage-${key}.json`);
const incompleteMarkets = fs.existsSync(marketCoverageFile)
  ? JSON.parse(fs.readFileSync(marketCoverageFile, 'utf8')) : [];
const coverageNotice = incompleteMarkets.length
  ? `시장 브리핑 수집 안내: ${incompleteMarkets.join(', ')}의 일부 영상은 수집 여부를 확인하지 못했습니다.` : '';
const markdown = regularEntries.length || marketBriefing
  ? assembleDigest(title, regularEntries, [marketBriefing, coverageNotice].filter(Boolean).join('\n\n'))
  : `${title}\n\n${rawItems.length ? '발행 기준을 충족한 영상 요약이 없습니다.' : '수집 조건에 맞는 공개 영상이 없습니다.'}`;
const publishedCount = regularEntries.length + (marketBriefing ? marketEntries.length : 0);
console.log(`Video summaries: ${publishedCount} published candidates, ${rawItems.length - publishedCount} skipped`);

fs.writeFileSync(outputFile, markdown.endsWith('\n') ? markdown : `${markdown}\n`);
console.log(`Saved: ${outputFile}`);

async function summarizeMarket(entries, total) {
  const evidence = entries.map(({ video, summary }) => ({
    id: video.videoId, channel: video.channelName, summary
  }));
  const prompt = `Write one Korean daily market briefing using all of the grounded video summaries below.
Return JSON only: {"paragraphs":[{"text":"Korean prose", "sources":["video ID"]}]}.
Combine all channels across topics instead of listing videos. Write up to five substantive paragraphs (aim for 3–5 when there is sufficient material). Merge repeated coverage without losing important figures, causal reasoning, or disagreements. Prioritize the Fed, US economy and stocks, then meaningful developments in Korea and other economies, rates, currencies, and global stock markets. Do not force topics without source evidence. Clearly distinguish confirmed facts from forecasts, speaker opinions, and unresolved disagreements. Write all prose in Korean, even for English sources. Each paragraph must cite supporting IDs from the evidence. No headings, lists, raw links, or claims outside the evidence.

Evidence:
${JSON.stringify(evidence)}`;
  const { paragraphs } = extractJsonObject(await callGeminiTextWithFallback(prompt, '시장 브리핑'));
  if (!Array.isArray(paragraphs) || !paragraphs.length || paragraphs.length > 5) {
    throw new Error('Invalid market briefing paragraph count');
  }
  const sourceTitles = new Map(entries.map(({ video, summary }) => [
    video.videoId, normalizeHeadingTitle(extractVideoTitle(summary))
  ]));
  const body = paragraphs.map(paragraph => {
    const text = String(paragraph?.text || '').replace(/\s+/g, ' ').trim();
    const ids = [...new Set(Array.isArray(paragraph?.sources) ? paragraph.sources : [])];
    if (!/[가-힣]/.test(text) || /^(?:[#>]|[*-]\s|\d+\.\s)|https?:\/\//.test(text) ||
        !ids.length || ids.some(id => !sourceTitles.has(id))) {
      throw new Error('Invalid market briefing paragraph or source');
    }
    const links = ids.slice(0, 4).map(id => `[${sourceTitles.get(id)}](https://www.youtube.com/watch?v=${id})`);
    return `${text} ${links.join(' · ')}`;
  });
  return [
    '## 시장 브리핑',
    ...body,
    `시장 브리핑 분석 영상: ${entries.length}개 (${new Set(entries.map(({ video }) => video.channel)).size}채널, 내용 확인 부족으로 제외: ${total - entries.length}개)`
  ].join('\n\n');
}

async function summarizeVideo(video, index, total) {
  const videoUrl = `https://www.youtube.com/watch?v=${video.videoId}`;
  const label = video.title || video.videoId;
  const spokenLanguage = detectSpokenLanguage(video);
  const spokenLanguageLabel = spokenLanguage === 'en' ? 'English' : spokenLanguage === 'ko' ? 'Korean' : 'non-Korean/non-English';

  const prompt = `You are writing one Korean YouTube video summary for a morning news digest.

This is video ${index} of ${total}. Focus only on this video. Do not summarize other videos.

TITLE LANGUAGE (mandatory; decide silently and never print this reasoning):
- Spoken-language hint: ${spokenLanguageLabel}.
- If the video is spoken in English: keep the original English title exactly. Do not translate it.
- If the video is spoken in Korean or any other language: write a natural Korean title. If the raw title is English or mixed, translate it into Korean; keep brand/product names.
- The raw JSON title may be a YouTube auto-translation. Never copy an English raw title for a Korean-spoken video.
- Examples: Korean-spoken video with raw title "The 3 things every parent should know" → Korean title. English-spoken video with the same raw title → keep it in English.

Output requirements:
- Return markdown only. No code fence. No explanations.
- Start with exactly one h2 video heading: ## [TITLE_FROM_TITLE_LANGUAGE_RULE](${videoUrl})
- Immediately after the h2 heading, write EVERY video's first section as the literal line **한 줄 인사이트** (bold marker included, exact text, nothing else on that line), followed by one 💡-prefixed sentence insight. NEVER write the insight sentence directly under the h2 without the **한 줄 인사이트** line — the bold section label is mandatory for all videos, same as the **핵심 요약** label.
- The first sentence after **핵심 요약** must NOT restate the video title. Start with the speaker, issue, claim, or data point instead.
- Section labels **한 줄 인사이트** and **핵심 요약** are required literal lines in every video summary.
- Do NOT include a digest title, channel heading, upload date, view count, duration, or transcript indicator.
- Section order: **한 줄 인사이트** → **핵심 요약** → **주요 타임라인**.
- 핵심 요약 = intro 1-2 sentences + 3-5 substantive numbered points with bold sub-headings. Each point has 1-3 sub-bullets.
- Base claims on the transcript or geminiTimestampNotes. Use the title and description only to identify the video, never as evidence for its claims. Exclude promotions and unrelated links.
- Include at least 3 distinct inline timestamp links in 핵심 요약 and 3-6 linked entries in 주요 타임라인, using the exact segment start times or note seconds: [MM:SS](https://www.youtube.com/watch?v=VIDEO_ID&t=SECONDS).
- If the source does not support a detailed summary of the main arguments, return only ${INSUFFICIENT_CONTENT}. Never publish a disclaimer or guess at missing details.
- Use exactly one inline timestamp per bullet. Two timestamps beside each other are not a range; avoid adjacent timestamp links like [03:07](...) [05:40](...). Put extra moments in 주요 타임라인 instead.
- No blockquote > prefix. No generic takeaway or 실무 적용 sentences. Stay faithful to what the speaker actually says.

Teaser-resolution requirements, very important:
- Korean finance/news titles often hide the answer behind teaser phrases such as "이 주식", "이 종목", "이 섹터", "3가지", "딱 4개", "수혜주", "유망섹터".
- In the summary, never use those teaser phrases as if they were the answer.
- Resolve the actual named stock, company, sector, place, policy, number, or example from the transcript or geminiTimestampNotes.
- For stock recommendations, name the actual company/ticker/sector when the speaker names it. Separate direct speaker claims from your inference.
- If the video never reveals the specific name, write "영상에서 구체명은 공개하지 않음" instead of repeating the teaser.

config/format.md:
${format}

agents/summarizer.md:
${guidance}

video JSON:
${JSON.stringify({
  title: video.title,
  videoId: video.videoId,
  channelName: video.channelName,
  transcriptSegments: video.transcriptSegments,
  geminiTimestampNotes: video.geminiTimestampNotes
})}`;

  try {
    const first = cleanMarkdown(await callGeminiTextWithFallback(prompt, label));
    if (first === INSUFFICIENT_CONTENT) {
      console.warn(`Skipping ${video.videoId}: model reported insufficient video evidence`);
      return null;
    }
    let markdown = normalizeVideoMarkdown(first, video);

    if (hasUnresolvedTeaser(markdown.slice(markdown.indexOf('\n') + 1))) {
      console.log(`Retrying teaser resolution for: ${video.title || video.videoId}`);
      const retryText = await callGeminiTextWithFallback(`${prompt}

Previous markdown still contained unresolved teaser wording such as 이 주식, 이 종목, or 이 섹터:
${markdown}

Rewrite the same markdown, preserving the required format, but replace every unresolved teaser phrase with the actual named stock/company/sector from the video JSON. If the video never reveals it, write "영상에서 구체명은 공개하지 않음".`, label);
      markdown = normalizeVideoMarkdown(cleanMarkdown(retryText), video);
    }
    markdown = await enforceTitleLanguage(markdown, video, prompt, label, spokenLanguage);
    const issue = summaryQualityIssue(markdown, video, seenInsights);
    if (!issue) return markdown;
    console.warn(`Skipping ${video.videoId}: ${issue}`);
  } catch (err) {
    console.warn(`Skipping ${video.videoId}: summary failed: ${err.message}`);
    recordFailure(label, { model: 'all', attempt: 99, message: err.message });
  }
  return null;
}

function detectSpokenLanguage(video) {
  const segments = Array.isArray(video.transcriptSegments) ? video.transcriptSegments : [];
  const transcript = segments.length >= 3
    ? segments.map(segment => segment.text || '').join(' ')
    : '';
  const channel = `${video.channelName || ''} ${video.channel || ''}`;
  const title = String(video.title || '');
  const description = String(video.description || '');

  const counts = text => ({
    hangul: (text.match(/[가-힣]/g) || []).length,
    latin: (text.match(/[A-Za-z]/g) || []).length,
    other: (text.match(/[\u3040-\u30ff\u4e00-\u9fff]/g) || []).length
  });

  const transcriptCounts = counts(transcript);
  if (transcriptCounts.hangul >= 20) return 'ko';
  if (transcriptCounts.other >= 20 && transcriptCounts.hangul < 5) return 'other';
  // A Korean channel name outranks an English auto-translated transcript:
  // yt-dlp falls back to English captions when Korean captions are missing.
  if (/[가-힣]/.test(channel)) return 'ko';
  if (transcriptCounts.latin >= 40) return 'en';

  if (/[가-힣]/.test(title)) return 'ko';
  const descriptionCounts = counts(description);
  if (descriptionCounts.hangul >= 20) return 'ko';
  if (descriptionCounts.other >= 20) return 'other';
  if (descriptionCounts.latin >= 40) return 'en';
  return 'ko';
}

function extractVideoTitle(markdown) {
  const match = String(markdown || '').match(/^## \[([^\n]+)\]\(https:\/\/www\.youtube\.com\/watch\?v=[\w-]+\)$/m);
  return match ? match[1].trim() : '';
}

function titleMatchesLanguage(title, language) {
  const hasHangul = /[가-힣]/.test(title);
  const hasLatin = /[A-Za-z]/.test(title);
  if (language === 'en') return hasLatin && !hasHangul;
  return hasHangul;
}

function titleFallback(video, language) {
  const raw = normalizeHeadingTitle(video.title);
  if (language === 'en' || /[가-힣]/.test(raw)) return raw || '영상 요약';
  const segments = Array.isArray(video.transcriptSegments) ? video.transcriptSegments : [];
  const text = `${video.description || ''} ${segments.map(segment => segment.text || '').join(' ')}`;
  const sentence = text.split(/(?<=[.!?。！？])\s+/).find(part => /[가-힣]/.test(part) && part.trim().length >= 8);
  if (sentence) return cleanSentence(sentence).slice(0, 80);
  return '영상 요약';
}

function replaceVideoTitle(markdown, title) {
  const safeTitle = normalizeHeadingTitle(title);
  return String(markdown || '').replace(/^## \[[^\n]+\]\((https:\/\/www\.youtube\.com\/watch\?v=[\w-]+)\)$/m, (_, url) => `## [${safeTitle}](${url})`);
}

async function enforceTitleLanguage(markdown, video, prompt, label, spokenLanguage) {
  const expected = spokenLanguage === 'en' ? 'English' : 'Korean';
  const currentTitle = extractVideoTitle(markdown);
  if (titleMatchesLanguage(currentTitle, spokenLanguage)) return markdown;

  console.warn(`Title language mismatch for ${video.videoId}: "${currentTitle}" (expected ${expected}); retrying.`);
  try {
    const retryText = await callGeminiTextWithFallback(`${prompt}

The h2 title language is wrong. The video's spoken language is ${expected}.
Previous markdown:
${markdown}

Rewrite the same markdown, preserving every section, but change only the h2 title to a ${expected} title. ${spokenLanguage === 'en' ? 'Keep the original English title exactly.' : 'Translate the title into natural Korean; do not copy an English raw title.'}`, label);
    const retried = normalizeVideoMarkdown(cleanMarkdown(retryText), video);
    if (titleMatchesLanguage(extractVideoTitle(retried), spokenLanguage)) return retried;
    return replaceVideoTitle(retried, titleFallback(video, spokenLanguage));
  } catch (err) {
    console.warn(`Title language retry failed for ${video.videoId}: ${err.message}`);
    return replaceVideoTitle(markdown, titleFallback(video, spokenLanguage));
  }
}

function normalizeVideoMarkdown(markdown, video) {
  let cleaned = markdown
    .replace(/^#\s+[^\n]*\n+/, '')
    .replace(/^###\s+📺[^\n]*\n+/m, '')
    .replace(/^---[ \t]*$/gm, '')
    .trim();

  // Find the first H2 that links to this video. Drop every other H2 line —
  // Gemini sometimes emits an extra unlinked `## [Title]` line in the body
  // that turns into a duplicate heading.
  const lines = cleaned.split('\n');
  let keptVideoH2 = false;
  const filtered = lines.filter(line => {
    if (!/^##\s+/.test(line)) return true;
    if (!keptVideoH2 && line.includes(`watch?v=${video.videoId}`)) {
      keptVideoH2 = true;
      return true;
    }
    return false;
  });
  cleaned = filtered.join('\n');

  if (!keptVideoH2) {
    const fallbackTitle = titleFallback(video, detectSpokenLanguage(video));
    cleaned = `## [${fallbackTitle}](https://www.youtube.com/watch?v=${video.videoId})\n\n${cleaned}`;
  }

  // Repair: if the insight sentence appears directly under the h2 heading
  // without the required **한 줄 인사이트** label line, insert the label
  // before it (review.js treats the bare-sentence case as a missing section).
  const repairLines = cleaned.split('\n');
  for (let i = 0; i < repairLines.length; i++) {
    if (/^##\s+/.test(repairLines[i]) && repairLines[i].includes(`watch?v=${video.videoId}`)) {
      let j = i + 1;
      while (j < repairLines.length && !repairLines[j].trim()) j++;
      const line = repairLines[j];
      if (line && line.trim().startsWith('💡') && !repairLines.slice(i + 1, j).some(l => l.includes('한 줄 인사이트'))) {
        repairLines.splice(j, 0, '**한 줄 인사이트**', '');
      }
      break;
    }
  }
  return repairLines.join('\n');
}

function assembleDigest(digestTitle, entries, marketBriefing) {
  const lines = [digestTitle, ''];
  if (marketBriefing) {
    lines.push(marketBriefing, '');
    if (entries.length) lines.push('---', '');
  }
  let currentChannelKey = '';

  for (const { video, summary } of entries) {
    const handle = String(video.channel || '').startsWith('@') ? video.channel : `@${video.channel || ''}`;
    const channelKey = handle || video.channelName || 'unknown';
    if (channelKey !== currentChannelKey) {
      if (currentChannelKey) lines.push('---', '');
      lines.push(`### 📺 [${video.channelName || handle || 'Unknown Channel'}](https://www.youtube.com/${handle})`, '');
      currentChannelKey = channelKey;
    } else {
      lines.push('---', '');
    }

    lines.push(summary.trim(), '');
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function findLatestRaw(dir) {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter(file => file.startsWith('raw-') && file.endsWith('.json'))
    .map(file => ({ file, mtime: fs.statSync(path.join(dir, file)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return files.length ? path.join(dir, files[0].file) : null;
}

async function callGeminiTextWithFallback(text, label) {
  const copilotText = await callCopilotTextWithFallback(text, geminiRequestTimeoutMs, label);
  if (copilotText !== null) return copilotText;

  const errors = [];

  for (const model of modelsToTry) {
    console.log(`Trying Gemini model: ${model}`);
    try {
      const response = await callGemini(model, text);
      const responseText = extractText(response);
      console.log(`Using Gemini model: ${model}`);
      return responseText;
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
      recordFailure(label, {
        model: `gemini/${model}`,
        attempt: 3,
        status: err.status,
        message: err.message
      });
      if (!isRetryableGeminiTextError(err)) throw err;
      console.warn(`Gemini text response failed, trying fallback: ${model} (${err.message.slice(0, 160)})`);
    }
  }

  throw new Error(`No configured Gemini model returned usable text. Tried: ${modelsToTry.join(', ')}\n${errors.join('\n')}`);
}

async function callGeminiVideoTimestampsWithFallback(video) {
  const errors = [];
  let quotaFailures = 0;
  let lastQuotaError;
  for (const model of modelsToTry) {
    try {
      try {
        return await callGeminiVideoTimestamps(model, video);
      } catch (err) {
        if (!/input token count exceeds|maximum (?:number of )?input tokens/i.test(err.body || '')) throw err;
        console.warn(`Retrying ${video.videoId} with lower visual resolution after the video token limit`);
        return await callGeminiVideoTimestamps(model, video, { mediaResolution: 'MEDIA_RESOLUTION_LOW' });
      }
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
      if (isQuotaError(err)) {
        quotaFailures++;
        lastQuotaError = err;
      } else if (!isMissingModelError(err) && !isVideoInputModelError(err) && !(err.status >= 500)) {
        throw err;
      }
    }
  }
  if (quotaFailures === modelsToTry.length) throw lastQuotaError;
  throw new Error(`No configured Gemini model worked for YouTube timestamp fallback. ${errors.join(' | ')}`);
}

async function callGeminiVideoTimestamps(model, video, generationConfig) {
  const videoUrl = `https://www.youtube.com/watch?v=${video.videoId}`;
  const text = `Analyze this YouTube video and return Korean timestamp notes for a morning news digest.

Return JSON only, no markdown, with this exact shape:
{
  "notes": [
    { "time": "MM:SS", "seconds": 0, "label": "Korean concrete point from the video" }
  ]
}

Requirements:
- Create 5 to 8 notes when possible.
- Use timestamps that actually correspond to the video.
- Use distinct timestamps across the material parts of the video, not just the introduction.
- Every seconds value must be within the video duration: ${video.duration > 0 ? `${video.duration} seconds` : 'unknown; use actual video times'}.
- Include names, numbers, claims and the speaker's supporting reasoning or examples where available.
- Use only details heard or seen in the video. If you cannot access the actual video or cannot substantiate three distinct points, return {"notes":[]}. Do not infer from the title.
- Video title: ${video.title || ''}`;

  const response = await callGemini(model, text, [
    { file_data: { file_uri: videoUrl } },
    { text }
  ], generationConfig);
  return normalizeTimestampNotes(extractJsonObject(extractText(response)).notes, video.videoId, video.duration);
}

async function callGemini(model, text, parts = [{ text }], generationConfig) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(geminiRequestTimeoutMs),
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts
        }
      ],
      generationConfig: {
        temperature: 0.2,
        topP: 0.8,
        ...generationConfig
      }
    })
  });

  if (!res.ok) {
    const err = await res.text();
    const error = new Error(`Gemini API failed (${res.status}): ${err.slice(0, 1200)}`);
    error.status = res.status;
    error.body = err;
    throw error;
  }
  return res.json();
}

function extractJsonObject(text) {
  const cleaned = cleanMarkdown(text);
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error(`Gemini did not return JSON: ${cleaned.slice(0, 300)}`);
  return JSON.parse(cleaned.slice(start, end + 1));
}

function normalizeTimestampNotes(notes, videoId, duration) {
  const maxSeconds = Number.isFinite(duration) && duration > 0 ? Math.floor(duration) : null;
  const usable = [];
  const times = new Set();
  const labels = new Set();
  for (const note of Array.isArray(notes) ? notes : []) {
    if (!note) continue;
    const seconds = Number.isFinite(note.seconds) ? Math.floor(note.seconds) : parseTimestamp(note.time);
    const label = String(note.label || '').replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(seconds) || seconds < 0 || (maxSeconds !== null && seconds > maxSeconds)) continue;
    if (label.length < 12 || labels.has(label) || times.has(seconds)) continue;
    times.add(seconds);
    labels.add(label);
    usable.push({
      time: formatCompactTimestamp(seconds),
      seconds,
      label,
      url: `https://www.youtube.com/watch?v=${videoId}&t=${seconds}`
    });
    if (usable.length === 8) break;
  }
  return usable.sort((a, b) => a.seconds - b.seconds);
}

function parseTimestamp(value) {
  const parts = String(value || '').split(':').map(part => parseInt(part, 10));
  if (parts.some(part => !Number.isFinite(part))) return NaN;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return NaN;
}

function cleanSentence(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[#>*_`\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
}

function formatCompactTimestamp(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function isMissingModelError(err) {
  return err?.status === 404 || /not found|NOT_FOUND|not supported for generateContent/i.test(err?.body || err?.message || '');
}

function isQuotaError(err) {
  return err?.status === 429 || /RESOURCE_EXHAUSTED|quota exceeded|rate[- ]?limit/i.test(err?.body || err?.message || '');
}

function isVideoInputModelError(err) {
  return /file[_ ]?data|video|youtube|unsupported|not supported/i.test(err?.body || err?.message || '');
}

function isRetryableGeminiTextError(err) {
  return isMissingModelError(err) ||
    isQuotaError(err) ||
    (Number.isFinite(err?.status) && err.status >= 500) ||
    /Gemini response did not contain text/i.test(err?.message || '');
}

function extractText(response) {
  const candidate = response?.candidates?.[0];
  if (candidate?.finishReason === 'MAX_TOKENS') throw new Error('Gemini response did not contain text suitable for publication: response truncated');
  const parts = candidate?.content?.parts?.filter(part => !part.thought) || [];
  const text = parts.map(part => part.text || '').join('\n').trim();
  if (!text) {
    throw new Error(`Gemini response did not contain text: ${JSON.stringify(response).slice(0, 1000)}`);
  }
  return text;
}

function cleanMarkdown(text) {
  return text
    .replace(/^```(?:markdown)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}
