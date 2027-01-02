#!/usr/bin/env node
/**
 * collect.js — Fetch recent YouTube videos using yt-dlp
 * Usage: node scripts/collect.js [--days N] [--date YYYY-MM-DD] [--from YYYY-MM-DD --to YYYY-MM-DD]
 *   --days 1  (default) → yesterday only → tmp/raw-YYYY-MM-DD.json
 *   --days 7            → last 7 days   → tmp/raw-YYYY-MM-DD_to_YYYY-MM-DD.json
 */

import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'node:os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

// Args
const argv = process.argv.slice(2);
const daysIdx = argv.indexOf('--days');
const days = daysIdx >= 0 ? Math.max(1, parseInt(argv[daysIdx + 1], 10) || 1) : 1;
const maxPerChannelIdx = argv.indexOf('--max-per-channel');
const maxPerChannel = maxPerChannelIdx >= 0 ? Math.max(1, parseInt(argv[maxPerChannelIdx + 1], 10) || 0) : 0; // 0 = unlimited
const maxVideosIdx = argv.indexOf('--max-videos');
const maxVideos = maxVideosIdx >= 0
  ? Math.max(1, parseInt(argv[maxVideosIdx + 1], 10) || 0)
  : Math.max(0, parseInt(process.env.DIGEST_MAX_VIDEOS || '0', 10) || 0); // 0 = unlimited
const channelIdx = argv.indexOf('--channel');
const singleChannel = channelIdx >= 0 ? argv[channelIdx + 1] : null;
const limitIdx = argv.indexOf('--limit');
const limit = limitIdx >= 0 ? Math.max(1, parseInt(argv[limitIdx + 1], 10) || 10) : 10;
const dateIdx = argv.indexOf('--date');
const dateArg = dateIdx >= 0 ? argv[dateIdx + 1] : null;
const fromIdx = argv.indexOf('--from');
const toIdx = argv.indexOf('--to');
const fromArg = fromIdx >= 0 ? argv[fromIdx + 1] : null;
const toArg = toIdx >= 0 ? argv[toIdx + 1] : null;

// Date range. Default = UTC, but DIGEST_TIMEZONE env var can shift the
// reference timezone (e.g. "Asia/Seoul", "America/New_York", or numeric "+09:00", "-05:00").
// "Yesterday" is computed in this timezone.
const tzOffsetMs = parseTimezoneOffset(process.env.DIGEST_TIMEZONE);
const nowAdjusted = new Date(Date.now() + tzOffsetMs);
let endDate = new Date(nowAdjusted);
endDate.setUTCDate(endDate.getUTCDate() - 1);
let startDate = new Date(endDate);
startDate.setUTCDate(startDate.getUTCDate() - (days - 1));

if (!singleChannel && dateArg) {
  assertIsoDate(dateArg, '--date');
  startDate = new Date(`${dateArg}T00:00:00Z`);
  endDate = new Date(`${dateArg}T00:00:00Z`);
}

if (!singleChannel && fromArg && toArg) {
  assertIsoDate(fromArg, '--from');
  assertIsoDate(toArg, '--to');
  startDate = new Date(`${fromArg}T00:00:00Z`);
  endDate = new Date(`${toArg}T00:00:00Z`);
  if (startDate > endDate) {
    console.error('❌ --from must be earlier than or equal to --to');
    process.exit(1);
  }
}

const endStr = endDate.toISOString().split('T')[0];
const startStr = startDate.toISOString().split('T')[0];
const key = startStr === endStr ? endStr : `${startStr}_to_${endStr}`;

function parseTimezoneOffset(tz) {
  if (!tz) return 0; // UTC default
  // Numeric: "+09:00", "-05:00", "+9", "-5"
  const numMatch = String(tz).match(/^([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (numMatch) {
    const sign = numMatch[1] === '-' ? -1 : 1;
    const h = parseInt(numMatch[2], 10);
    const m = parseInt(numMatch[3] || '0', 10);
    return sign * (h * 60 + m) * 60 * 1000;
  }
  // Named timezone via Intl
  try {
    const d = new Date();
    const local = new Date(d.toLocaleString('en-US', { timeZone: tz }));
    const utc = new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }));
    return local.getTime() - utc.getTime();
  } catch {
    console.warn(`Unknown DIGEST_TIMEZONE "${tz}", falling back to UTC`);
    return 0;
  }
}

function assertIsoDate(dateValue, flagName) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
    console.error(`❌ ${flagName} must be YYYY-MM-DD format`);
    process.exit(1);
  }
}

const channelsFile = path.join(ROOT, 'config', 'channels.txt');
const keywordsFile = path.join(ROOT, 'config', 'keywords.txt');
const tmpDir = path.join(ROOT, 'tmp');

// Single-channel mode: ignore date range, fetch last N videos from one handle
let mode = 'multi';
let channelKey = null;
if (singleChannel) {
  mode = 'channel';
  const sanitized = singleChannel.replace(/^@/, '').replace(/[^A-Za-z0-9가-힣_-]/g, '');
  channelKey = `channel-${sanitized}-${endStr}`;
}
const outputFile = path.join(tmpDir, `raw-${mode === 'channel' ? channelKey : key}.json`);

fs.mkdirSync(tmpDir, { recursive: true });

// If YOUTUBE_COOKIES_B64 is set (from GitHub Secret in CI), decode to a temp file
// so yt-dlp can use authenticated cookies and bypass anonymous-access restrictions.
let cookiesFile = null;
if (process.env.YOUTUBE_COOKIES_B64) {
  const cookiesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-cookies-'));
  process.on('exit', () => fs.rmSync(cookiesDir, { recursive: true, force: true }));
  cookiesFile = path.join(cookiesDir, 'cookies.txt');
  fs.writeFileSync(cookiesFile, Buffer.from(process.env.YOUTUBE_COOKIES_B64, 'base64'), { mode: 0o600 });
  console.log(`🍪 Using YouTube cookies from env (${fs.statSync(cookiesFile).size} bytes)`);

  // Cookie-expiry check: Netscape format columns are
  //   domain  flag  path  secure  expiration  name  value
  // Warn loudly if the most-recently-expiring auth cookie is < 7 days away.
  try {
    const cookieText = fs.readFileSync(cookiesFile, 'utf8');
    const nowSec = Math.floor(Date.now() / 1000);
    const authNames = new Set(['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', '__Secure-1PSID', '__Secure-3PSID']);
    let maxAuthExpiry = 0;
    for (const line of cookieText.split('\n')) {
      if (!line || line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length < 7) continue;
      const expiry = parseInt(parts[4], 10);
      const name = parts[5];
      if (!Number.isFinite(expiry) || expiry === 0) continue;
      if (authNames.has(name)) maxAuthExpiry = Math.max(maxAuthExpiry, expiry);
    }
    if (maxAuthExpiry > 0) {
      const daysLeft = Math.floor((maxAuthExpiry - nowSec) / 86400);
      if (maxAuthExpiry < nowSec) {
        console.error(`❌ COOKIE EXPIRED — YouTube auth cookies in YOUTUBE_COOKIES_B64 expired ${Math.abs(daysLeft)} day(s) ago. Refresh per README step 7.`);
        process.exit(2); // distinct exit code so CI can flag this clearly
      } else if (daysLeft <= 7) {
        console.warn(`⚠️  COOKIE EXPIRES SOON — auth cookies expire in ${daysLeft} day(s). Refresh per README step 7 before they break the daily run.`);
      } else {
        console.log(`   cookies valid for ~${daysLeft} more day(s)`);
      }
    }
  } catch (err) {
    console.warn(`   (cookie expiry check skipped: ${err.message})`);
  }
}
const cookieArgs = cookiesFile ? ['--cookies', cookiesFile] : [];

// Channels list: from --channel arg (single) or channels.txt (multi).
// channels.txt supports per-channel follow filters:
//   @channel :: 오건영, another keyword
const channels = mode === 'channel'
  ? [{ handle: singleChannel, requiredKeywords: [] }]
  : fs.readFileSync(channelsFile, 'utf8')
      .split('\n')
      .map(parseChannelLine)
      .filter(Boolean);

if (mode === 'multi' && startStr === endStr) {
  const marketHandles = fs.readFileSync(path.join(ROOT, 'config', 'market-channels.txt'), 'utf8')
    .split('\n').map(parseChannelLine).filter(Boolean);
  for (const { handle, requiredKeywords: [playlistId] } of marketHandles) {
    const existing = channels.find(entry => entry.handle === handle);
    const marketEntry = { handle, marketBriefing: true, playlistId, requiredKeywords: [] };
    if (existing) Object.assign(existing, marketEntry);
    else channels.push(marketEntry);
  }
}

const keywords = mode === 'channel'
  ? []  // no keyword filter in single-channel mode
  : (fs.existsSync(keywordsFile)
    ? fs.readFileSync(keywordsFile, 'utf8')
        .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
    : []);

if (mode === 'channel') {
  console.log(`🎯 Channel mode: ${singleChannel}, last ${limit} videos (no date filter)`);
} else {
  console.log(`📅 Range: ${startStr} → ${endStr} (${days} day${days > 1 ? 's' : ''})`);
  console.log(`🌐 Timezone: ${process.env.DIGEST_TIMEZONE || 'UTC (default)'}`);
}
console.log(`📺 Channels: ${channels.length}`);
if (mode !== 'channel') {
  const filteredChannels = channels.filter(c => c.requiredKeywords.length > 0).length;
  if (filteredChannels > 0) console.log(`👤 Follow filters: ${filteredChannels} channel${filteredChannels > 1 ? 's' : ''}`);
}
console.log(`🔑 Keywords: ${keywords.length > 0 ? keywords.join(', ') : 'none (all videos)'}\n`);

const ytdlpCheck = spawnSync('yt-dlp', ['--version'], { encoding: 'utf8' });
if (ytdlpCheck.error || ytdlpCheck.status !== 0) {
  console.error('❌ yt-dlp not found in PATH. Install: https://github.com/yt-dlp/yt-dlp/releases');
  process.exit(1);
}

const startStrYtdlp = startStr.replace(/-/g, '');
const endStrYtdlp = endStr.replace(/-/g, '');
const youtubeClientArgs = [
  '--js-runtimes', 'node',
  '--extractor-args', 'youtube:player_client=default,web,android,ios,tv',
  '--add-header', 'Accept-Language: ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7'
];

// Subtitle language tiers, fetched in order. We request the narrowest useful set
// first (Korean) and only widen to English when Korean is unavailable.
// IMPORTANT: never request `all`. With `all`, yt-dlp downloads every available
// auto-translated track (100+ languages, ~0.5 MB each) for a single video, which
// quickly trips YouTube's HTTP 429 rate limiter. The 429 then cascades to later
// videos in the same run, producing the recurring "자막 미제공" gaps — especially on
// prolific channels (e.g. 머니인사이드) that post several long videos per day.
const SUBTITLE_LANG_TIERS = ['ko-orig,ko', 'en-orig,en'];
const captionLanguages = SUBTITLE_LANG_TIERS.join(',').split(',');
// Optional outbound proxy. YouTube blocks caption/timedtext downloads from many
// datacenter IP ranges (e.g. GitHub Actions runners), so yt-dlp returns no
// subtitles there even though the same request succeeds from a residential IP.
// Set YOUTUBE_PROXY (e.g. http://user:pass@host:port or socks5://host:port) to
// route all requests through a residential/mobile proxy and restore transcripts
// in CI. Inert when unset.
const proxyUrl = (process.env.YOUTUBE_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || '').trim();
const proxyArgs = proxyUrl ? ['--proxy', proxyUrl] : [];
if (proxyUrl) {
  console.log('🌐 YouTube proxy enabled');
}

const channelSource = (process.env.DIGEST_CHANNEL_SOURCE || 'yt-dlp').toLowerCase();
if (!['yt-dlp', 'web', 'rss'].includes(channelSource)) {
  console.warn(`Unknown DIGEST_CHANNEL_SOURCE "${channelSource}", falling back to yt-dlp`);
}

const PLAYLIST_END = mode === 'channel' ? limit : Math.max(50, days * 20);

// Concurrency: how many channels to fetch in parallel.
// Default 5 keeps us under YouTube's per-IP burst limit while cutting wall-time ~5x.
const concurrencyIdx = argv.indexOf('--concurrency');
const concurrency = Math.max(1, Math.min(
  10,
  concurrencyIdx >= 0 ? parseInt(argv[concurrencyIdx + 1], 10) || 5 :
    parseInt(process.env.DIGEST_CONCURRENCY || '', 10) || 5
));
console.log(`⚙️  Concurrency: ${concurrency} channel${concurrency > 1 ? 's' : ''} in parallel\n`);

// Per-channel fetch — pure function, safe to run in parallel.
async function fetchChannel(channelEntry) {
  const handle = channelEntry.handle.startsWith('@') ? channelEntry.handle : `@${channelEntry.handle}`;
  const requiredKeywords = channelEntry.requiredKeywords || [];
  const url = `https://www.youtube.com/${handle}/videos`;
  const out = [];
  const log = [];
  const push = (msg) => log.push(msg);

  push(`Fetching ${handle}${requiredKeywords.length ? ` (follow filter: ${requiredKeywords.join(', ')})` : ''}...`);

  let videos = [];
  const marketBriefing = channelEntry.marketBriefing === true;
  let marketIncomplete = false;
  const preferWeb = !marketBriefing && channelSource === 'web';
  const preferRss = !marketBriefing && channelSource === 'rss';
  if (preferWeb) {
    videos = await fetchChannelPageVideos(handle, push);
  } else if (preferRss) {
    videos = await fetchRssVideos(handle, push);
  }

  const fetchList = (authArgs = [], tabUrl = url) => runCommand('yt-dlp', [
    ...authArgs,
    ...proxyArgs,
    '--dump-json',
    '--skip-download',
    '--ignore-no-formats-error',
    ...youtubeClientArgs,
    ...(marketBriefing
      ? channelEntry.playlistId || tabUrl.endsWith('/streams')
        ? ['--playlist-end', '150'] : ['--dateafter', startStrYtdlp, '--break-on-reject']
      : ['--playlist-end', String(PLAYLIST_END)]),
    '--ignore-errors',
    '--no-warnings',
    tabUrl
  ], { timeout: 180000, maxBuffer: 200 * 1024 * 1024 });

  if (marketBriefing) {
    const byId = new Map();
    const tabs = channelEntry.playlistId ? ['playlist'] : ['videos', 'shorts', 'streams'];
    for (const tab of tabs) {
      const tabUrl = tab === 'playlist'
        ? `https://www.youtube.com/playlist?list=${encodeURIComponent(channelEntry.playlistId)}`
        : `https://www.youtube.com/${handle}/${tab}`;
      let result = await fetchList(cookieArgs, tabUrl);
      if (cookieArgs.length && result.status !== 101 && !result.stdout.trim()) result = await fetchList([], tabUrl);
      if (result.status !== 0 && result.status !== 101) {
        marketIncomplete = true;
        push(`  ⚠️  Market listing not fully available: ${handle}/${tab}`);
      }
      let undated = 0;
      let scanned = 0;
      let reachedOlder = false;
      for (const line of result.stdout.split('\n')) {
        if (!line) continue;
        try {
          const video = JSON.parse(line);
          scanned++;
          if (video.upload_date < startStrYtdlp && !['is_upcoming', 'is_live'].includes(video.live_status)) reachedOlder = true;
          if (video.id && video.upload_date) byId.set(video.id, video);
          else if (video.id) undated++;
        } catch {
          // Ignore non-JSON yt-dlp output.
        }
      }
      if (undated || ((tab === 'streams' || tab === 'playlist') && scanned >= 150 && !reachedOlder)) {
        marketIncomplete = true;
        push(`  ⚠️  ${handle}/${tab}: complete date coverage could not be confirmed`);
      }
    }
    // RSS supplies recent uploads if yt-dlp could not resolve their dates.
    for (const video of channelEntry.playlistId ? [] : await fetchRssVideos(handle, push)) {
      if (byId.has(video.id) || video.upload_date !== startStrYtdlp) continue;
      const info = await fetchVideoInfoDict(`https://www.youtube.com/watch?v=${video.id}`, cookieArgs);
      if (info) byId.set(video.id, { ...video, ...info, upload_date: info.upload_date || video.upload_date });
      else marketIncomplete = true;
    }
    videos = [...byId.values()];
  } else if (videos.length === 0) {
    if (preferWeb) push('  ↪️  Channel page parse empty/failed; retrying channel metadata with yt-dlp');
    if (preferRss) push('  ↪️  RSS feed empty/failed; retrying channel metadata with yt-dlp');

    let listResult = await fetchList(cookieArgs);
    if (cookieArgs.length > 0 && (listResult.status !== 0 || !listResult.stdout.trim())) {
      // Cookies failed (e.g. expired/invalidated). Try anonymous as a last resort.
      push('  ↪️  Authenticated metadata fetch was empty/failed; retrying without cookies');
      listResult = await fetchList();
    } else if (cookieArgs.length === 0) {
      // No cookies configured at all — single anonymous attempt.
    }

    if (listResult.status !== 0 && !listResult.stdout) {
      const stderr = (listResult.stderr || '').split('\n').filter(Boolean).slice(0, 3).join(' | ');
      push(`  ⚠️  yt-dlp failed: ${stderr.slice(0, 400)}`);
      videos = await fetchChannelPageVideos(handle, push);
      if (videos.length === 0) videos = await fetchRssVideos(handle, push);
      if (videos.length === 0) {
        push(`  ❌ No usable channel metadata from yt-dlp, channel page, or RSS`);
        return { handle, videos: out, log };
      }
    } else {
      if (listResult.stderr && listResult.stderr.length > 0) {
        const errLines = listResult.stderr.split('\n').filter(l => l.trim() && !l.includes('WARNING')).slice(0, 2).join(' | ');
        if (errLines) push(`  ⚠️  yt-dlp stderr: ${errLines.slice(0, 300)}`);
      }

      videos = listResult.stdout.split('\n').filter(Boolean).map(l => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);

      if (videos.length === 0) {
        push(`  ↪️  No videos in yt-dlp metadata response; retrying with channel page`);
        videos = await fetchChannelPageVideos(handle, push);
        if (videos.length === 0) videos = await fetchRssVideos(handle, push);
      }
    }
  }

  if (videos.length === 0) {
    push(`  ⏭️  No videos in metadata response`);
    return { handle, videos: out, log, marketIncomplete };
  }
  push(`  → Got ${videos.length} videos with full metadata`);
  if (videos[0]) push(`     newest upload_date: ${videos[0].upload_date} (target: ${startStrYtdlp}..${endStrYtdlp})`);

  let matched = 0;
  let savedThisChannel = 0;

  for (const video of videos) {
    const cap = marketBriefing ? 0 : mode === 'channel' ? limit : maxPerChannel;
    if (cap > 0 && savedThisChannel >= cap) {
      push(`  🛑 Reached cap of ${cap} videos for this channel`);
      break;
    }

    const videoId = video.id;
    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;

    const uploadDate = video.upload_date;
    if (!uploadDate) continue;
    if (mode !== 'channel') {
      if (uploadDate < startStrYtdlp) {
        if (marketBriefing) continue;
        break;
      }
      if (uploadDate > endStrYtdlp) continue;
    }

    const restricted = marketBriefing
      ? video.is_private || video.needs_subscription || video.is_members_only ||
        ['private', 'subscriber_only', 'premium_only', 'needs_auth', 'unlisted'].includes(video.availability) ||
        ['is_live', 'is_upcoming'].includes(video.live_status)
      : shouldSkipRestrictedVideo(video);
    if (restricted) {
      push(`  ⏭️  Skipped (restricted/members-only): ${video.title}`);
      continue;
    }

    matched++;

    const captionFailures = new Set();
    const fetchSubtitles = async (langSpec, authArgs = []) => {
      const result = await runCommand('yt-dlp', [
        ...authArgs,
        ...proxyArgs,
        '--write-auto-sub',
        '--write-sub',
        '--sub-lang', langSpec,
        '--sub-format', 'json3/vtt',
        '--skip-download',
        '--ignore-no-formats-error',
        '--retries', '2',
        '--extractor-retries', '3',
        '--sleep-subtitles', '1',
        ...youtubeClientArgs,
        '--no-warnings',
        '-o', path.join(tmpDir, '%(id)s.%(ext)s'),
        videoUrl
      ], { timeout: 60000 });

      for (const code of result.stderr.match(/\b(?:401|403|429)\b/g) || []) captionFailures.add(`HTTP ${code}`);
      if (result.stderr.includes('Process timed out')) captionFailures.add('yt-dlp timeout');
      if (result.status !== 0 && captionFailures.size === 0) captionFailures.add('yt-dlp failed');

      const files = sortSubtitleFiles(fs.readdirSync(tmpDir).filter(f => f.startsWith(`${videoId}.`) && /\.(json3|vtt)$/.test(f)));
      let usable = null;
      for (const file of files) {
        const subtitlePath = path.join(tmpDir, file);
        try {
          if (!usable) {
            const text = fs.readFileSync(subtitlePath, 'utf8');
            const segments = file.endsWith('.json3') ? parseJSON3Segments(text) : parseVTTSegments(text);
            usable = usableCaption(segments, file);
            if (!usable) captionFailures.add('empty or insufficient subtitle track');
          }
        } finally {
          fs.rmSync(subtitlePath, { force: true });
        }
      }
      return usable;
    };

    // A downloaded file is not necessarily usable. Try the other language or
    // authentication mode before falling back to direct analysis.
    let captions = null;
    for (const langSpec of SUBTITLE_LANG_TIERS) {
      captions = await fetchSubtitles(langSpec, cookieArgs);
      if (!captions && cookieArgs.length > 0 && !captionFailures.has('HTTP 429')) {
        captions = await fetchSubtitles(langSpec);
      }
      if (captions || captionFailures.has('HTTP 429')) break;
    }

    let perVideoInfo = null;
    if (!captions && !captionFailures.has('HTTP 429')) {
      // RSS/listing entries may not include caption URLs or video duration.
      const cachedEntries = subtitleMetadataEntries(video);
      if (cachedEntries.length === 0) perVideoInfo = await fetchVideoInfoDict(videoUrl, cookieArgs);
      captions = await fetchTranscriptFromMetadata(
        perVideoInfo ? subtitleMetadataEntries(perVideoInfo) : cachedEntries, captionFailures
      );
    }

    const transcript = captions?.transcript || '';
    const hasTranscript = Boolean(captions);

    if (requiredKeywords.length > 0 && !matchesKeywords(video, transcript, requiredKeywords)) {
      push(`  ⏭️  Skipped (no follow keyword): ${video.title}`);
      continue;
    }

    if (!marketBriefing && keywords.length > 0 && !matchesKeywords(video, transcript, keywords)) {
      push(`  ⏭️  Skipped (no keyword): ${video.title}`);
      continue;
    }

    const uploadDateStr = `${uploadDate.slice(0,4)}-${uploadDate.slice(4,6)}-${uploadDate.slice(6,8)}`;

    out.push({
      channel: handle,
      ...(marketBriefing ? { marketBriefing: true } : {}),
      channelName: video.channel || video.uploader || handle,
      videoId,
      title: video.title || 'Untitled',
      views: video.view_count || 0,
      uploadDate: uploadDateStr,
      duration: video.duration || perVideoInfo?.duration || 0,
      transcript,
      transcriptSegments: captions?.segments || [],
      description: video.description || '',
      hasTranscript
    });
    savedThisChannel++;

    const captionStatus = captions
      ? `${captions.segments.length} transcript segments via ${captions.source}`
      : `no usable captions: ${[...captionFailures].join(', ') || 'no supported tracks returned'}`;
    push(`  📝 [${uploadDateStr}] ${video.title} (${captionStatus})`);
  }

  if (matched === 0) push(`  ⏭️  No videos in range`);
  return { handle, videos: out, log, marketIncomplete };
}

async function fetchChannelPageVideos(handle, push) {
  const cleanHandle = handle.startsWith('@') ? handle : `@${handle}`;
  const pageUrl = `https://www.youtube.com/${cleanHandle}/videos`;
  try {
    const response = await fetchWithTimeout(pageUrl, {
      headers: {
        'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
        'User-Agent': 'Mozilla/5.0'
      }
    }, 30000);
    if (!response.ok) {
      push(`  ⚠️  Channel page fetch failed: HTTP ${response.status}`);
      return [];
    }
    const html = await response.text();
    const videos = parseChannelPageVideos(html);
    if (videos.length > 0) push(`  → Got ${videos.length} videos from channel page`);
    return videos;
  } catch (error) {
    push(`  ⚠️  Channel page fetch failed: ${error.message}`);
    return [];
  }
}

function parseChannelPageVideos(html) {
  const seen = new Set();
  const videos = [];
  const idMatches = [...html.matchAll(/"videoId":"([\w-]{11})"/g)];

  for (const match of idMatches) {
    const videoId = match[1];
    if (seen.has(videoId)) continue;
    seen.add(videoId);

    const blockEnd = html.indexOf('"richItemRenderer"', match.index + 20);
    const block = html.slice(match.index, blockEnd > match.index ? blockEnd : match.index + 30000);
    const title = decodeJsonText(regexGroup(block, /"lockupMetadataViewModel":\{"title":\{"content":"((?:\\.|[^"\\])+)"/));
    if (!title) continue;

    const relativeTime = decodeJsonText(regexGroup(block, /"text":\{"content":"((?:\\.|[^"\\])*(?:분|시간|일|주|개월|년) 전)"/));
    const uploadDate = relativeTimeToUploadDate(relativeTime);
    if (!uploadDate) continue;

    const durationText = decodeJsonText(regexGroup(block, /"thumbnailBadgeViewModel":\{"text":"([^"]+)"/));

    videos.push({
      id: videoId,
      title,
      upload_date: uploadDate,
      channel: '',
      uploader: '',
      duration: durationTextToSeconds(durationText),
      view_count: 0,
      description: '',
      availability: 'public'
    });

    if (videos.length >= PLAYLIST_END) break;
  }

  return videos;
}

function regexGroup(text, pattern) {
  const match = text.match(pattern);
  return match ? match[1] : '';
}

function decodeJsonText(value) {
  if (!value) return '';
  try {
    return JSON.parse(`"${value}"`).replace(/\s+/g, ' ').trim();
  } catch {
    return String(value).replace(/\\u0026/g, '&').replace(/\s+/g, ' ').trim();
  }
}

function relativeTimeToUploadDate(value) {
  const text = String(value || '').trim();
  const match = text.match(/(\d+)\s*(분|시간|일|주|개월|년) 전/);
  if (!match) return '';

  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return '';

  const date = new Date(Date.now() + tzOffsetMs);
  const unit = match[2];
  if (unit === '분') date.setUTCMinutes(date.getUTCMinutes() - amount);
  else if (unit === '시간') date.setUTCHours(date.getUTCHours() - amount);
  else if (unit === '일') date.setUTCDate(date.getUTCDate() - amount);
  else if (unit === '주') date.setUTCDate(date.getUTCDate() - amount * 7);
  else if (unit === '개월') date.setUTCMonth(date.getUTCMonth() - amount);
  else if (unit === '년') date.setUTCFullYear(date.getUTCFullYear() - amount);

  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

function durationTextToSeconds(value) {
  const parts = String(value || '').split(':').map(part => Number(part));
  if (parts.some(part => !Number.isFinite(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

async function fetchRssVideos(handle, push) {
  const channelId = await resolveChannelId(handle, push);
  if (!channelId) return [];

  const rssUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
  try {
    const response = await fetchWithTimeout(rssUrl, {}, 30000);
    if (!response.ok) {
      push(`  ⚠️  RSS feed failed: HTTP ${response.status}`);
      return [];
    }
    const xml = await response.text();
    const videos = parseYoutubeRss(xml);
    if (videos.length > 0) push(`  → Got ${videos.length} videos from RSS feed`);
    return videos;
  } catch (error) {
    push(`  ⚠️  RSS feed failed: ${error.message}`);
    return [];
  }
}

async function resolveChannelId(handle, push) {
  const cleanHandle = handle.startsWith('@') ? handle : `@${handle}`;
  const urls = [
    `https://www.youtube.com/${cleanHandle}`,
    `https://www.youtube.com/${cleanHandle}/videos`
  ];

  for (const url of urls) {
    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
          'User-Agent': 'Mozilla/5.0'
        }
      }, 30000);
      if (!response.ok) continue;
      const html = await response.text();
      const channelId = extractChannelId(html);
      if (channelId) return channelId;
    } catch {
      // Try the next channel URL form.
    }
  }

  push(`  ⚠️  Could not resolve RSS channel id for ${cleanHandle}`);
  return '';
}

function extractChannelId(html) {
  const patterns = [
    /<meta[^>]+itemprop=["']channelId["'][^>]+content=["'](UC[^"']+)["']/,
    /<meta[^>]+content=["'](UC[^"']+)["'][^>]+itemprop=["']channelId["']/,
    /"channelId":"(UC[^"]+)"/,
    /"externalId":"(UC[^"]+)"/,
    /youtube\.com\/channel\/(UC[\w-]+)/
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return match[1];
  }
  return '';
}

function parseYoutubeRss(xml) {
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(match => match[1]);
  return entries.map(entry => {
    const videoId = xmlText(entry, 'yt:videoId');
    const title = decodeXml(xmlText(entry, 'title'));
    const published = xmlText(entry, 'published') || xmlText(entry, 'updated');
    const channelName = decodeXml(xmlText(entry, 'name'));
    const description = decodeXml(xmlText(entry, 'media:description'));
    const uploadDate = published ? new Date(published).toISOString().slice(0, 10).replace(/-/g, '') : '';

    if (!videoId || !uploadDate) return null;
    return {
      id: videoId,
      title: title || 'Untitled',
      upload_date: uploadDate,
      channel: channelName,
      uploader: channelName,
      duration: 0,
      view_count: 0,
      description,
      availability: 'public'
    };
  }).filter(Boolean);
}

function xmlText(xml, tagName) {
  const escaped = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`));
  return match ? match[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').trim() : '';
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function shouldSkipRestrictedVideo(video) {
  const text = [video.title, video.description, video.availability, video.live_status, video.release_timestamp]
    .filter(Boolean)
    .join('\n')
    .toLocaleLowerCase();

  return Boolean(
    video.is_private ||
    video.needs_subscription ||
    video.is_members_only ||
    /members[- ]only|member only|membership|join this channel|멤버십|회원 전용|구독자 전용|비공개|프리미어 공개 전|premiere/.test(text)
  );
}

function usableCaption(segments, source) {
  if (segments.length < 3) return null;
  const transcript = segments.map(s => s.text).join(' ');
  return transcript.length > 100 ? { segments, transcript, source } : null;
}

async function fetchTranscriptFromMetadata(entries, failures) {
  for (const { url, lang, ext } of entries) {
    try {
      const res = await fetch(url, {
        headers: {
          'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
          'User-Agent': 'Mozilla/5.0'
        },
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) {
        failures.add(`timedtext HTTP ${res.status}`);
        if (res.status === 429) break;
        continue;
      }
      const text = await res.text();
      const segments = ext === 'json3' ? parseJSON3Segments(text) : parseVTTSegments(text);
      const captions = usableCaption(segments, `${lang}.${ext} timedtext`);
      if (captions) return captions;
      failures.add('empty or insufficient timedtext track');
    } catch (err) {
      failures.add(err.name === 'TimeoutError' ? 'timedtext timeout' : 'timedtext request failed');
    }
  }

  return null;
}

async function fetchVideoInfoDict(videoUrl, authArgs = []) {
  // Pulls subtitles/automatic_captions which channel-listing --dump-json omits.
  const tryRun = (auth) => runCommand('yt-dlp', [
    ...auth,
    ...proxyArgs,
    '--dump-single-json',
    '--skip-download',
    '--ignore-no-formats-error',
    ...youtubeClientArgs,
    '--no-warnings',
    videoUrl
  ], { timeout: 60000, maxBuffer: 50 * 1024 * 1024 });

  let result = await tryRun(authArgs);
  if ((result.status !== 0 || !result.stdout.trim()) && authArgs.length > 0) {
    result = await tryRun([]);
  }
  if (!result.stdout || !result.stdout.trim()) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

function subtitleMetadataEntries(video) {
  const entries = [];
  const pools = [video.subtitles || {}, video.automatic_captions || {}];

  for (const pool of pools) {
    for (const [lang, items] of Object.entries(pool)) {
      if (!['ko-orig', 'ko', 'en-orig', 'en'].includes(lang) || !Array.isArray(items)) continue;
      for (const ext of ['json3', 'vtt']) {
        const item = items.find(track => track?.url && track.ext === ext);
        if (item) entries.push({ lang, ext, url: item.url });
      }
    }
  }

  return entries.sort((a, b) =>
    captionLanguages.indexOf(a.lang) - captionLanguages.indexOf(b.lang)
  );
}

function parseChannelLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  const [handlePart, keywordPart = ''] = trimmed.split('::');
  const handle = handlePart.trim();
  if (!handle) return null;

  const requiredKeywords = keywordPart
    .split(',')
    .map(keyword => keyword.trim())
    .filter(Boolean);

  return { handle, requiredKeywords };
}

function runCommand(command, args, { timeout = 60000, maxBuffer = 20 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutSize = 0;
    let stderrSize = 0;
    let timedOut = false;
    let overflow = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeout);

    child.stdout.on('data', chunk => {
      stdoutSize += chunk.length;
      if (stdoutSize <= maxBuffer) stdoutChunks.push(chunk);
      else {
        overflow = true;
        child.kill('SIGTERM');
      }
    });

    child.stderr.on('data', chunk => {
      stderrSize += chunk.length;
      if (stderrSize <= maxBuffer) stderrChunks.push(chunk);
      else {
        overflow = true;
        child.kill('SIGTERM');
      }
    });

    child.on('error', error => {
      clearTimeout(timer);
      resolve({ status: 1, stdout: '', stderr: error.message, error });
    });

    child.on('close', code => {
      clearTimeout(timer);
      const stderr = Buffer.concat(stderrChunks).toString('utf8') + (timedOut ? '\nProcess timed out' : '') + (overflow ? '\nOutput exceeded maxBuffer' : '');
      resolve({
        status: code ?? (timedOut || overflow ? 1 : 0),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr
      });
    });
  });
}

function matchesKeywords(video, transcript, requiredKeywords) {
  if (requiredKeywords.length === 0) return true;

  const haystack = [video.title, video.description, transcript]
    .filter(Boolean)
    .join('\n')
    .toLocaleLowerCase();

  return requiredKeywords.some(keyword => haystack.includes(keyword.toLocaleLowerCase()));
}

function sortSubtitleFiles(files) {
  const languageRank = file => captionLanguages.indexOf(file.split('.')[1]);

  const formatRank = (file) => file.endsWith('.json3') ? 0 : 1;

  return [...files].sort((a, b) =>
    languageRank(a) - languageRank(b) || formatRank(a) - formatRank(b) || a.localeCompare(b)
  );
}

// Tiny concurrency limiter — runs `tasks` with at most `n` in flight.
async function runWithConcurrency(items, n, taskFn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      // spawnSync inside still blocks this worker, but other workers run
      // concurrently in their own microtask queues — the OS schedules the
      // child processes in parallel. Net effect: ~Nx wall-time speedup.
      results[i] = await Promise.resolve().then(() => taskFn(items[i]));
    }
  });
  await Promise.all(workers);
  return results;
}

const channelResults = await runWithConcurrency(channels, concurrency, fetchChannel);
const marketCoverage = channelResults.filter(result => result.marketIncomplete).map(result => result.handle);
if (channels.some(channel => channel.marketBriefing)) {
  fs.writeFileSync(path.join(tmpDir, `market-coverage-${key}.json`), JSON.stringify(marketCoverage));
}

// Print logs in original channel order so output stays readable
const results = [];
let okChannels = 0;
let failedChannels = 0;
for (const r of channelResults) {
  for (const line of r.log) console.log(line);
  results.push(...r.videos);
  if (r.log.some(l => l.includes('❌'))) failedChannels++;
  else okChannels++;
}

if (mode !== 'channel' && maxVideos > 0 && results.length > maxVideos) {
  console.log(`\n✂️  Limiting digest from ${results.length} to ${maxVideos} videos`);
  results.length = maxVideos;
}

fs.writeFileSync(outputFile, JSON.stringify(results, null, 2));
console.log(`\n✅ Saved ${results.length} videos to ${outputFile}`);
console.log(`   Channels: ${okChannels} ok, ${failedChannels} failed`);

// Empty-collection alert: distinguishes "no uploads yesterday" (normal) from
// "every channel exploded" (cookies expired / IP banned / yt-dlp broken).
// Multi-day runs (--days 7) where 0 videos came back from N>=10 channels are
// almost always a systemic failure, not a quiet day.
if (mode !== 'channel') {
  const allFailed = channels.length > 0 && failedChannels === channels.length;
  const suspiciousEmpty = results.length === 0 && (days >= 3 || channels.length >= 8);
  if (allFailed) {
    console.error(`\n❌ ALL ${channels.length} channels failed. Likely cause: cookies expired, IP blocked, or yt-dlp outdated. Check earlier ❌ lines.`);
    process.exit(3); // CI flag: systemic failure
  } else if (suspiciousEmpty) {
    console.error(`\n❌ EMPTY COLLECTION — 0 videos across ${channels.length} channels over ${days} day(s). Possible auth/cookie issue or YouTube rate-limit. Refusing to publish an empty digest.`);
    process.exit(4);
  }
}

function parseVTTSegments(vtt) {
  const segments = [];
  const blocks = vtt.split(/\r?\n\r?\n+/);
  const seen = new Set();

  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const tsIdx = lines.findIndex(l => l.includes('-->'));
    if (tsIdx < 0) continue;

    const timeLine = lines[tsIdx];
    const m = timeLine.match(/^((?:\d{2,}:)?\d{2}:\d{2}(?:\.\d{3})?)\s+-->\s+((?:\d{2,}:)?\d{2}:\d{2}(?:\.\d{3})?)/);
    if (!m) continue;

    const text = lines
      .slice(tsIdx + 1)
      .map(l => l.replace(/<[^>]+>/g, '').trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!text) continue;

    const normalizeTime = value => value.split('.')[0].padStart(8, '00:');
    const start = normalizeTime(m[1]);
    const end = normalizeTime(m[2]);
    const dedupKey = `${start}|${text}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    segments.push({ start, end, text });
  }

  return segments;
}

function parseJSON3Segments(jsonText) {
  const segments = [];
  const seen = new Set();
  let data;

  try {
    data = JSON.parse(jsonText);
  } catch {
    return segments;
  }

  for (const event of Array.isArray(data?.events) ? data.events : []) {
    if (!Array.isArray(event.segs) || !Number.isFinite(event.tStartMs)) continue;

    const text = event.segs
      .map(seg => seg.utf8 || '')
      .join('')
      .replace(/\s+/g, ' ')
      .trim();

    if (!text || text === '\n') continue;

    const startSec = Math.max(0, Math.floor(event.tStartMs / 1000));
    const endSec = Math.max(startSec, Math.floor((event.tStartMs + (event.dDurationMs || 0)) / 1000));
    const start = formatSeconds(startSec);
    const end = formatSeconds(endSec);
    const dedupKey = `${start}|${text}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    segments.push({ start, end, text });
  }

  return segments;
}

function formatSeconds(totalSeconds) {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
