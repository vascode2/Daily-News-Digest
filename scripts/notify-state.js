import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const tmpDir = path.join(ROOT, 'tmp');

let state = null;
let statusFile = null;

export function initNotifyState(key) {
  const safeKey = String(key || new Date().toISOString().slice(0, 10))
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  if (state && state.key === safeKey) return state;
  state = {
    key: safeKey,
    startedAt: new Date().toISOString(),
    warnings: [],
    errors: [],
    usage: {}
  };
  statusFile = path.join(tmpDir, `notify-${safeKey}.json`);
  return state;
}

export function recordFailure(label, failure) {
  if (!state) initNotifyState();
  const entry = {
    video: label || 'unknown',
    model: failure.model || 'unknown',
    attempt: failure.attempt || 99,
    status: failure.status || null,
    message: String(failure.message || '').slice(0, 300)
  };
  if (entry.attempt === 1) state.warnings.push(entry);
  else state.errors.push(entry);
}

export function recordUsage(model) {
  if (!state) initNotifyState();
  state.usage[model] = (state.usage[model] || 0) + 1;
  state.finalModel = model;
}

export function flushNotifyState() {
  if (!state) return;
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(statusFile, JSON.stringify(state, null, 2));
}

export function finishNotifyState() {
  if (!state) return;
  state.finishedAt = new Date().toISOString();
  flushNotifyState();
}
