import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const key = '2026-12-31';
const ids = ['caption0001', 'recover0001', 'nosource001', 'badmodel001', 'duplicates1', 'teaser00001', 'repeat00001', 'outside0001', 'recovered02'];
const env = { PATH: process.env.PATH, DIGEST_SKIP_NOTION: 'true' };

function sandbox(t, scripts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'tmp', 'output', 'config', 'agents']) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  for (const script of scripts) fs.copyFileSync(new URL(`../scripts/${script}`, import.meta.url), path.join(root, 'scripts', script));
  return root;
}

function write(root, file, value) {
  fs.writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
}

function run(root, script, args = [], vars = {}, mock = '') {
  if (mock) write(root, 'mock.mjs', mock);
  return spawnSync(process.execPath, [
    ...(mock ? ['--import', pathToFileURL(path.join(root, 'mock.mjs')).href] : []), path.join(root, 'scripts', script), ...args
  ], { cwd: root, env: { ...env, ...vars }, encoding: 'utf8', timeout: 5000 });
}

function ok(result) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function markdown(id, title, issue = '') {
  const link = seconds => `[00:${seconds}](https://www.youtube.com/watch?v=${id}&t=${seconds})`;
  const facts = ['산업 투자가 지난해보다 크게 증가했고 나머지는 기존 설비에 배정됐다.', '중소기업 고용은 하락했지만 수출 제조업의 채용은 늘었다.', '금리 인하 이후 회사채 발행 비용이 떨어지면서 사업 투자 여력이 커졌다.'];
  return `## [${title}](https://www.youtube.com/watch?v=${id})

**한 줄 인사이트**
💡 ${title}의 핵심은 자금 조달 비용과 고용이다.

**핵심 요약**
발표자는 설비 투자와 기업 수요를 비교했다. ${issue}

${facts.map((fact, i) => `${i + 1}. **자료 분석 ${i + 1}**\n   - ${fact} ${link(10 * (i + 1))}`).join('\n\n')}

**주요 타임라인**
${facts.map((fact, i) => `- ${link(10 * (i + 1))} ${fact}`).join('\n')}`;
}

function videos() {
  return ids.map((videoId, i) => ({
    videoId, title: i === 0 ? 'The [Investment] Forecast' : `한국경제 분석 ${i + 1}`,
    channel: '@news', duration: 60, description: '설명란만의 정보',
    hasTranscript: i === 0 || i === 3 || (i >= 5 && i <= 7),
    transcriptSegments: i === 2 ? [{}, {}, {}] : i === 0 || i === 3 || (i >= 5 && i <= 7)
      ? [10, 20, 30].map(seconds => ({ start: `00:00:${seconds}`, text: 'The company added investment and increased employment this year.' })) : []
  }));
}

const scripts = ['summarize-gemini.js', 'notify-state.js', 'digest-quality.js', 'review.js', 'publish.js', 'notion.js'];

test('only sourced, usable summaries reach the digest; long video recovery and later videos still work', t => {
  const root = sandbox(t, scripts);
  const raw = videos();
  write(root, `tmp/raw-${key}.json`, raw);
  write(root, 'agents/summarizer.md', '');
  write(root, 'config/format.md', '');
  const response = Object.fromEntries(raw.map(({ videoId, title }) => [videoId, markdown(videoId, title)]));
  response[ids[0]] = markdown(ids[0], 'The Investment Forecast', '외국인이 주식을 순매도했다.').replace('**주요 타임라인**', '---\n\n**주요 타임라인**');
  response[ids[5]] = markdown(ids[5], raw[5].title, '이 주식이 핵심이다.');
  response[ids[6]] = response[ids[6]].replace(`💡 ${raw[6].title}`, '💡 The Investment Forecast');
  response[ids[7]] = response[ids[7]].replaceAll('t=30)', 't=300)');
  const result = run(root, 'summarize-gemini.js', [], {
    GEMINI_API_KEY: 'fixture', GEMINI_MODEL: 'primary', GEMINI_FALLBACK_MODELS: 'secondary,tertiary',
    COPILOT_API_TOKEN: 'fixture', COPILOT_MODEL: 'deprecated'
  }, `
    const drafts = ${JSON.stringify(response)};
    const seen = new Set();
    globalThis.fetch = async (url, request) => {
      if (url.startsWith('https://api.githubcopilot.com/')) return new Response('{"error":{"code":"model_deprecated"}}', { status: 400 });
      const { contents: [{ parts }], generationConfig } = JSON.parse(request.body);
      const id = parts[0].file_data?.file_uri.split('=')[1] ?? Object.keys(drafts).find(id => parts[0].text.includes('watch?v=' + id + ')'));
      let text;
      if (parts.length === 2) {
        if (id === '${ids[8]}' && url.includes('/models/primary:')) return new Response('Rate limit', { status: 429 });
        if (id === '${ids[8]}' && url.includes('/models/secondary:')) return new Response('Model overloaded', { status: 503 });
        if (id === '${ids[1]}' && !seen.has(id)) {
          seen.add(id);
          return new Response('The input token count exceeds the maximum number of tokens allowed', { status: 400 });
        }
        if (id === '${ids[1]}' && generationConfig.mediaResolution !== 'MEDIA_RESOLUTION_LOW') throw new Error('missing low resolution retry');
        const notes = [10, 20, 30].map(seconds => ({ seconds, label: '산업별 발표자가 보고한 자료와 실적 ' + seconds }));
        text = JSON.stringify({ notes: id === '${ids[2]}' ? [] : id === '${ids[4]}' ? [{ ...notes[0], seconds: -10 }, notes[0], notes[0]] : notes });
      } else if (id === '${ids[3]}') {
        return Response.json({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: drafts[id] }] } }] });
      } else {
        text = drafts[id];
      }
      return Response.json({ candidates: [{ content: { parts: [{ text }] } }] });
    };
  `);
  ok(result);
  const digest = fs.readFileSync(path.join(root, `tmp/summaries-${key}.md`), 'utf8');
  assert.deepEqual([...digest.matchAll(/^## .*watch\?v=([\w-]+)/gm)].map(match => match[1]), [ids[0], ids[1], ids[8]]);
  ok(run(root, 'review.js'));
  ok(run(root, 'publish.js'));
  assert.match(fs.readFileSync(path.join(root, `output/${key}.md`), 'utf8'), /요약 성공: 3개 \| 품질 기준 미달로 제외: 6개/);
});

test('market videos become one sourced Korean briefing without individual video headings', t => {
  const root = sandbox(t, scripts);
  const raw = videos().slice(0, 2).map(video => ({ ...video, marketBriefing: true }));
  write(root, `tmp/raw-${key}.json`, raw);
  write(root, 'agents/summarizer.md', '');
  write(root, 'config/format.md', '');
  const draft = markdown(ids[0], 'The [Investment] Forecast');
  ok(run(root, 'summarize-gemini.js', [], { GEMINI_API_KEY: 'fixture', GEMINI_YOUTUBE_FALLBACK_LIMIT: '0' }, `
    globalThis.fetch = async (_url, request) => {
      const { contents: [{ parts: [{ text }] }] } = JSON.parse(request.body);
      const response = text.startsWith('Write one Korean daily market briefing')
        ? JSON.stringify({ paragraphs: [{ text: '3.5% 기준금리에서 미국 연준의 금리 전망과 국내 수출 기업의 투자 여건을 함께 점검했다.', sources: ['${ids[0]}'] }] })
        : ${JSON.stringify(draft)};
      return Response.json({ candidates: [{ content: { parts: [{ text: response }] } }] });
    };
  `));
  ok(run(root, 'review.js'));
  ok(run(root, 'publish.js'));
  const published = fs.readFileSync(path.join(root, `output/${key}.md`), 'utf8');
  assert.match(published, /^## 시장 브리핑$/m);
  assert.match(published, /미국 연준의 금리 전망.*\[The Investment Forecast\]\(https:\/\/www\.youtube\.com\/watch\?v=caption0001\)/);
  assert.doesNotMatch(published, /^## \[/m);
  assert.match(published, /시장 브리핑 분석 영상: 1개 \(1채널, 내용 확인 부족으로 제외: 1개\)/);
  assert.match(published, /채널: 1개 \| 영상: 1개/);
  assert.match(published, /요약 성공: 1개 \| 품질 기준 미달로 제외: 1개/);
});

test('zero fallback attempts never call the API and cannot replace a previously published digest', t => {
  const root = sandbox(t, scripts);
  write(root, `tmp/raw-${key}.json`, [videos()[1]]);
  write(root, `output/${key}.md`, 'existing digest');
  write(root, 'agents/summarizer.md', '');
  write(root, 'config/format.md', '');
  ok(run(root, 'summarize-gemini.js', [], { GEMINI_API_KEY: 'fixture', GEMINI_YOUTUBE_FALLBACK_LIMIT: '0' }, `
    globalThis.fetch = async () => { process.exit(88); };
  `));
  ok(run(root, 'review.js'));
  assert.equal(run(root, 'publish.js').status, 1);
  assert.equal(fs.readFileSync(path.join(root, `output/${key}.md`), 'utf8'), 'existing digest');
});

test('review blocks a full-looking summary based only on the description', t => {
  const root = sandbox(t, scripts);
  write(root, `tmp/summaries-${key}.md`, `# Digest\n\n### 📺 [채널](https://www.youtube.com/@news)\n\n${markdown(ids[0], '투자 전망 분석', '자막이 없어 제목과 설명을 바탕으로 정리했다.')}`);
  assert.equal(run(root, 'review.js').status, 1);
  assert.equal(run(root, 'publish.js').status, 1);
  assert.equal(fs.existsSync(path.join(root, `output/${key}.md`)), false);
});

test('an unreadable Korean subtitle falls through to short-form English VTT without using the description', t => {
  const root = sandbox(t, ['collect.js']);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  write(root, 'bin/yt-dlp', `#!/usr/bin/env node
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    const id = 'caption0001';
    if (args.includes('--version')) console.log('fixture');
    else if (args.includes('--dump-json')) console.log(JSON.stringify({ id, upload_date: '20261231', title: 'Sample', description: 'description must not be copied to transcript' }));
    else if (args.includes('--write-sub')) {
      const a = args[args.indexOf('-o') + 1].split('%')[0];
      if (args[args.indexOf('--sub-lang') + 1].startsWith('ko')) fs.writeFileSync(a + id + '.ko.json3', '{}');
      else fs.writeFileSync(a + id + '.en.vtt', 'WEBVTT\\n\\n' + [10, 20, 30].map(n => '00:' + n + '.000 --> 00:' + (n + 2) + '.000\\n' + 'Long substantive caption for the economic story at ' + n).join('\\n\\n'));
    }
  `);
  fs.chmodSync(path.join(bin, 'yt-dlp'), 0o755);
  ok(run(root, 'collect.js', ['--channel', '@sample'], { PATH: `${bin}${path.delimiter}${env.PATH}` }));
  const [raw] = fs.readdirSync(path.join(root, 'tmp')).filter(file => file.startsWith('raw-'));
  const [video] = JSON.parse(fs.readFileSync(path.join(root, 'tmp', raw), 'utf8'));
  assert.equal(video.hasTranscript, true);
  assert.equal(video.transcriptSegments[2].start, '00:00:30');
  assert.doesNotMatch(video.transcript, /description must not be copied/);
});

test('daily market collection crosses tabs without inheriting the regular cap or duplicating uploads', t => {
  const root = sandbox(t, ['collect.js']);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  write(root, 'config/channels.txt', '@market :: filtered-word\n@regular\n');
  write(root, 'config/market-channels.txt', '@market\n@publisher :: PLbriefing\n');
  write(root, 'bin/yt-dlp', `#!/usr/bin/env node
    const args = process.argv.slice(2);
    const url = args.at(-1);
    if (args.includes('--version')) console.log('fixture');
    else if (args.includes('--dump-json')) {
      if (url.includes('@publisher')) process.exit(9);
      const names = url.endsWith('playlist?list=PLbriefing') ? ['episode1'] : url.includes('@regular') ? ['reg1', 'reg2'] : url.endsWith('/videos') ? ['main1', 'main2'] : url.endsWith('/shorts') ? ['main2', 'short1'] : ['live1'];
      for (const id of names) console.log(JSON.stringify({ id, title: id, upload_date: '20261231' }));
      if (url.includes('@market')) process.exitCode = 101;
    }
  `);
  fs.chmodSync(path.join(bin, 'yt-dlp'), 0o755);
  ok(run(root, 'collect.js', ['--date', key, '--max-per-channel', '1'], { PATH: `${bin}${path.delimiter}${env.PATH}` },
    'globalThis.fetch = async () => new Response("", {status: 404});'));
  const raw = JSON.parse(fs.readFileSync(path.join(root, `tmp/raw-${key}.json`), 'utf8'));
  assert.deepEqual(raw.filter(video => video.marketBriefing).map(video => video.videoId), ['main1', 'main2', 'short1', 'live1', 'episode1']);
  assert.deepEqual(raw.filter(video => !video.marketBriefing).map(video => video.videoId), ['reg1']);
});

test('a backfill can be republished by its heading date instead of taking an unrelated prior day', t => {
  const root = sandbox(t, ['notion-republish.js', 'publish.js', 'notion.js']);
  write(root, 'output/2026-12-30.md', '# 📰 News Digest — 2026.12.30\n\nUnrelated day');
  write(root, `output/${key}.md`, `# 📰 News Digest — 2026.12.31\n\n${markdown(ids[0], '당일 분석')}`);
  // Strict publishing must fail when Notion is disabled, but should have selected the correct digest.
  const result = run(root, 'notion-republish.js', ['--first', key, '--last', key]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Saved: .+2026-12-31\.md/);
  assert.equal(fs.readFileSync(path.join(root, 'output/2026-12-30.md'), 'utf8'), '# 📰 News Digest — 2026.12.30\n\nUnrelated day');
});

test('sorting dry-run does not move pages out of a leftover temporary container', t => {
  const root = sandbox(t, ['notion-sort.js', 'notion-sort-lib.js']);
  const result = run(root, 'notion-sort.js', ['--dry-run'], { NOTION_TOKEN: 'fixture', NOTION_PAGE_ID: 'root' }, `
    globalThis.fetch = async (url, opts) => {
      if (opts.method !== 'GET') throw new Error('Dry-run attempted a mutation: ' + opts.method);
      const page = (id, title) => ({ id, type: 'child_page', child_page: { title } });
      return Response.json({ results: url.includes('/root/') ? [page('tmp', 'sort temp'), page('a', '📰 2026-12-31'), page('b', '📰 2026-12-30')] : [page('c', '📰 2026-12-29')] });
    };
  `);
  ok(result);
  assert.match(result.stdout, /No pages moved/);
});
