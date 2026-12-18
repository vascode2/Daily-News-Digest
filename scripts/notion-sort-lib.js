// Pure helpers for notion-sort.js (no env or network access, so they are testable).

const D = '\\d{4}-\\d{2}-\\d{2}';
const DIGEST_TITLES = [
  new RegExp(`^📰\\s*(${D})$`),                                  // daily
  new RegExp(`^📰\\s*Weekly News Digest\\s+${D}\\s*~\\s*(${D})$`, 'i'), // weekly (sort by end date)
  new RegExp(`^📺\\s*Channel News Digest:\\s*@.+\\((${D})\\)$`, 'i')    // channel
];

// Sort date of a generated digest title, or null for any other page title
// (e.g. "Planning 2026-12-20" must never be treated as a digest).
export function dateKey(title) {
  const text = String(title || '').trim();
  for (const re of DIGEST_TITLES) {
    const m = text.match(re);
    if (m) return m[1];
  }
  return null;
}

// True when moving dated[0..split] below the rest leaves the whole list
// newest-first: the prefix itself, the rest, and the seam between them.
export function prefixMoveIsSafe(dated, split) {
  const result = [...dated.slice(split + 1), ...dated.slice(0, split + 1)];
  for (let i = 0; i < result.length - 1; i++) {
    if (result[i].date < result[i + 1].date) return false;
  }
  return true;
}
