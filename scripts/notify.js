#!/usr/bin/env node
/**
 * notify.js — Send Telegram alerts for digest failures and model fallbacks.
 *
 * Reads tmp/notify-<key>.json written by summarize-gemini.js. Sends nothing on
 * a clean success, so a quiet chat means the digest ran normally.
 *
 * Usage:
 *   node scripts/notify.js             # send pending alerts
 *   node scripts/notify.js --dry-run   # print alerts without sending
 *   node scripts/notify.js --test      # send a connection test message
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const tmpDir = path.join(ROOT, 'tmp');

const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const threadId = process.env.TELEGRAM_MESSAGE_THREAD_ID;
const jobStatus = process.env.JOB_STATUS || 'unknown';
const runUrl = process.env.RUN_URL || '';
const digestName = process.env.DIGEST_NAME || 'Digest';
const dryRun = process.argv.includes('--dry-run');
const testMode = process.argv.includes('--test');

const statusFile = findLatestStatus(tmpDir);
let status = null;
if (statusFile) {
  try {
    status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  } catch (err) {
    console.warn(`Could not read ${statusFile}: ${err.message}`);
  }
}

if (testMode) {
  const label = process.env.TELEGRAM_TEST_LABEL || 'Daily News Digest';
  const text = [
    '✅ Telegram 알림 테스트',
    `${label} 알림이 정상적으로 연결되었습니다.`
  ].join('\n');
  if (dryRun) {
    console.log(text);
    process.exit(0);
  }
  if (!token || !chatId) {
    console.error('Telegram is not configured (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).');
    process.exit(1);
  }
  await sendTelegram(text);
  console.log('Test message sent.');
  process.exit(0);
}

const messages = buildMessages(status);
if (messages.length === 0) {
  console.log('No warnings or errors to notify.');
  process.exit(0);
}

if (dryRun) {
  console.log(messages.join('\n\n---\n\n'));
  process.exit(0);
}

if (!token || !chatId) {
  console.log('Telegram not configured; skipping notification.');
  process.exit(0);
}

for (const message of messages) {
  await sendTelegram(message);
}
console.log(`Sent ${messages.length} Telegram message(s).`);

function findLatestStatus(dir) {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter(file => file.startsWith('notify-') && file.endsWith('.json'))
    .map(file => ({ name: file, mtime: fs.statSync(path.join(dir, file)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return files.length > 0 ? path.join(dir, files[0].name) : null;
}

function buildMessages(state) {
  const messages = [];
  const key = state?.key || 'unknown';
  const warnings = Array.isArray(state?.warnings) ? state.warnings : [];
  const errors = Array.isArray(state?.errors) ? state.errors : [];
  if (jobStatus === 'cancelled' && warnings.length === 0 && errors.length === 0) {
    return messages;
  }
  const failed = jobStatus === 'failure';

  if (failed) {
    const lines = [`🚨 ${digestName} 실행 실패 (${key})`];
    if (errors.length > 0) {
      lines.push('', '모델 오류:', ...formatList(errors, 5));
    }
    if (warnings.length > 0) {
      lines.push('', `모델 경고 ${warnings.length}건`);
    }
    if (runUrl) lines.push('', `실행 로그: ${runUrl}`);
    messages.push(lines.join('\n'));
    return messages;
  }

  if (warnings.length > 0) {
    messages.push([
      `⚠️ ${digestName} 모델 경고 (${key})`,
      '첫 번째 모델이 실패해 fallback으로 진행했습니다.',
      ...formatList(warnings),
      runUrl ? `실행 로그: ${runUrl}` : ''
    ].filter(Boolean).join('\n'));
  }

  if (errors.length > 0) {
    messages.push([
      `❌ ${digestName} 모델 오류 (${key})`,
      state?.fallback === 'gemini-api'
        ? '일부 영상은 Copilot 체인 전체가 실패해 Gemini API fallback으로 진행했습니다.'
        : '두 번째 모델도 실패했습니다. 이후 fallback 결과를 확인하세요.',
      ...formatList(errors),
      runUrl ? `실행 로그: ${runUrl}` : ''
    ].filter(Boolean).join('\n'));
  }

  return messages;
}

function formatList(entries, limit = 8) {
  const lines = entries.slice(0, limit).map(formatEntry);
  if (entries.length > limit) {
    lines.push(`- ... 외 ${entries.length - limit}건`);
  }
  return lines;
}

function formatEntry(entry) {
  const video = entry.video ? `[${entry.video}] ` : '';
  const model = entry.model || 'unknown model';
  const status = entry.status ? ` (HTTP ${entry.status})` : '';
  const message = String(entry.message || '').replace(/\s+/g, ' ').slice(0, 240);
  return `- ${video}${model}${status}: ${message}`;
}

async function sendTelegram(text) {
  for (const chunk of chunkText(text)) {
    const body = {
      chat_id: chatId,
      text: chunk,
      disable_web_page_preview: true
    };
    if (threadId && Number.isFinite(Number(threadId))) {
      body.message_thread_id = Number(threadId);
    }
    await sendChunk(body);
  }
}

async function sendChunk(body) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!res.ok) {
        const detail = await res.text();
        const error = new Error(`Telegram sendMessage failed (${res.status}): ${detail.slice(0, 300)}`);
        error.status = res.status;
        throw error;
      }
      return;
    } catch (err) {
      lastError = err;
      const retryable = !err.status || err.status === 429 || err.status >= 500;
      if (!retryable || attempt === 3) break;
      console.warn(`Telegram send failed (attempt ${attempt}/3): ${String(err.message).slice(0, 200)}`);
      await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
    }
  }
  throw lastError;
}

function chunkText(text, max = 4000) {
  if (text.length <= max) return [text];
  const chunks = [];
  let current = '';
  for (const line of text.split('\n')) {
    if ((current ? `${current}\n${line}` : line).length > max) {
      if (current) chunks.push(current);
      current = line.slice(0, max);
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
