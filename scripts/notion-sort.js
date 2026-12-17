#!/usr/bin/env node
/**
 * notion-sort.js — Sort digest child pages under NOTION_PAGE_ID by date.
 *
 * Notion cannot reorder child pages in place (move-to-same-parent returns 400)
 * and `move` appends at the bottom. So we move every dated child page into a
 * temporary container, then move them back in date order; the first move
 * (newest) ends up on top.
 *
 * Usage: node scripts/notion-sort.js [--dry-run] [--ascending]
 * Requires NOTION_TOKEN and NOTION_PAGE_ID.
 */

const token = process.env.NOTION_TOKEN;
const parentPageId = process.env.NOTION_PAGE_ID;
const dryRun = process.argv.includes('--dry-run');
const ascending = process.argv.includes('--ascending');
const recoverOnly = process.argv.includes('--recover-only');
const fixOrder = process.argv.includes('--fix-order');
const API = 'https://api.notion.com/v1';
const VERSION = process.env.NOTION_VERSION || '2026-03-11';

if (!token || !parentPageId) {
  console.error('❌ NOTION_TOKEN and NOTION_PAGE_ID must be set');
  process.exit(1);
}

const H = {
  'Authorization': `Bearer ${token}`,
  'Content-Type': 'application/json',
  'Notion-Version': VERSION
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function nf(url, options = {}, { tries = 5 } = {}) {
  let last;
  for (let attempt = 0; attempt < tries; attempt++) {
    const res = await fetch(url, { headers: H, ...options });
    if (res.status === 429 || res.status >= 500) {
      last = res;
      const retryAfter = parseFloat(res.headers.get('retry-after') || '0');
      await sleep(retryAfter > 0 ? retryAfter * 1000 : 600 * (attempt + 1));
      continue;
    }
    return res;
  }
  return last;
}

async function jf(url, options) {
  const res = await nf(url, options);
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { ok: res.ok, status: res.status, body, text };
}

function childPageTitle(block) {
  return block?.child_page?.title || '';
}

function dateKey(title) {
  const text = String(title || '');
  const range = text.match(/(\d{4}-\d{2}-\d{2})\s*~\s*(\d{4}-\d{2}-\d{2})/);
  if (range) return range[2];
  const day = text.match(/(\d{4}-\d{2}-\d{2})/);
  return day ? day[1] : null;
}

async function listChildren(blockId) {
  const out = [];
  let cursor;
  do {
    const url = new URL(`${API}/blocks/${blockId}/children`);
    url.searchParams.set('page_size', '100');
    if (cursor) url.searchParams.set('start_cursor', cursor);
    const { ok, body, status } = await jf(url.toString(), { method: 'GET' });
    if (!ok) throw new Error(`list children ${status}`);
    out.push(...(body.results || []));
    cursor = body.has_more ? body.next_cursor : null;
  } while (cursor);
  return out;
}

async function moveTo(pageId, parentId) {
  const { ok, status, text } = await jf(`${API}/pages/${pageId}/move`, {
    method: 'POST',
    body: JSON.stringify({ parent: { type: 'page_id', page_id: parentId } })
  });
  if (!ok) throw new Error(`move ${status}: ${text.slice(0, 200)}`);
}

async function createChildPage(parentId, title) {
  const { ok, status, body, text } = await jf(`${API}/pages`, {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'page_id', page_id: parentId },
      properties: { title: { title: [{ text: { content: title } }] } }
    })
  });
  if (!ok) throw new Error(`create temp ${status}: ${text.slice(0, 200)}`);
  return body;
}

async function archive(blockId) {
  const { ok, status } = await jf(`${API}/blocks/${blockId}`, { method: 'DELETE' });
  if (!ok) {
    await jf(`${API}/pages/${blockId}`, {
      method: 'PATCH',
      body: JSON.stringify({ in_trash: true })
    });
  }
}

async function recoverTempContainers(children) {
  const temps = children.filter(block =>
    block.type === 'child_page' && /^(⏳\s*)?(sort|migration) temp/i.test(childPageTitle(block))
  );
  for (const temp of temps) {
    console.log(`↩️  recovering pages from "${childPageTitle(temp)}" (${temp.id})`);
    const inner = await listChildren(temp.id);
    for (const page of inner.filter(block => block.type === 'child_page')) {
      await moveTo(page.id, parentPageId);
      await sleep(350);
    }
    await archive(temp.id);
  }
  return temps.length > 0;
}

async function recoverOnlyPages() {
  const children = await listChildren(parentPageId);
  const temps = children.filter(block =>
    block.type === 'child_page' && /^(⏳\s*)?(sort|migration) temp/i.test(childPageTitle(block))
  );
  if (temps.length === 0) {
    console.log('No temp containers found; nothing to recover.');
    return;
  }
  let total = 0;
  for (const temp of temps) {
    const inner = await listChildren(temp.id);
    const pages = inner.filter(block => block.type === 'child_page');
    console.log(`↩️  "${childPageTitle(temp)}" (${temp.id}): ${pages.length} page(s)`);
    for (const page of pages) {
      await moveTo(page.id, parentPageId);
      await sleep(350);
      total++;
    }
    console.log(`   recovered ${pages.length} page(s); temp container left in place.`);
  }
  const after = await listChildren(parentPageId);
  const dated = after.filter(block => block.type === 'child_page' && dateKey(childPageTitle(block)));
  console.log(`✅ Recovered ${total} page(s). No pages were deleted. Parent now has ${dated.length} dated page(s).`);
}

async function fixInvertedPrefix() {
  const children = await listChildren(parentPageId);
  const dated = children
    .filter(block => block.type === 'child_page' && dateKey(childPageTitle(block)))
    .map(block => ({ id: block.id, title: childPageTitle(block), date: dateKey(childPageTitle(block)) }));

  let split = -1;
  for (let i = 0; i < dated.length - 1; i++) {
    if (dated[i].date < dated[i + 1].date) { split = i; break; }
  }
  if (split < 0) {
    console.log('Order is already newest-first; nothing to move.');
    return;
  }

  const prefix = dated.slice(0, split + 1);
  console.log(`Found inversion: "${dated[split].title}" -> "${dated[split + 1].title}"`);
  console.log(`Moving ${prefix.length} older page(s) below the newer block...`);

  const tempTitle = '⏳ sort temp';
  let temp = children.find(block => block.type === 'child_page' && childPageTitle(block) === tempTitle);
  if (!temp) {
    temp = await createChildPage(parentPageId, tempTitle);
    console.log(`Created temp container ${temp.id}`);
  }

  for (const page of prefix) {
    await moveTo(page.id, temp.id);
    await sleep(350);
  }
  for (const page of prefix) {
    await moveTo(page.id, parentPageId);
    await sleep(350);
  }

  const after = await listChildren(parentPageId);
  const afterDated = after.filter(block => block.type === 'child_page' && dateKey(childPageTitle(block)));
  console.log(`✅ Moved ${prefix.length} older page(s) below the newer block. No pages were deleted.`);
  console.log(`Top 5 now: ${afterDated.slice(0, 5).map(block => childPageTitle(block)).join(' | ')}`);
}

(async () => {
  if (fixOrder) {
    console.log('🔧 Fixing inverted Notion page order (older prefix only)\n');
    await fixInvertedPrefix();
    return;
  }
  if (recoverOnly) {
    console.log('🔁 Notion recovery only (no sorting, no deletion)\n');
    await recoverOnlyPages();
    return;
  }
  console.log(`🔀 Notion digest sort${dryRun ? ' (dry-run)' : ''}${ascending ? ' (oldest first)' : ' (newest first)'}\n`);

  let children = await listChildren(parentPageId);
  if (await recoverTempContainers(children)) {
    children = await listChildren(parentPageId);
  }

  const items = children
    .filter(block => block.type === 'child_page' && dateKey(childPageTitle(block)))
    .map(block => ({
      id: block.id,
      title: childPageTitle(block),
      date: dateKey(childPageTitle(block))
    }));

  const ignored = children.filter(block =>
    block.type === 'child_page' && !dateKey(childPageTitle(block))
  );
  if (ignored.length > 0) {
    const names = ignored.slice(0, 5).map(childPageTitle).join(', ');
    console.log(`Ignoring ${ignored.length} non-dated page(s): ${names}${ignored.length > 5 ? ', …' : ''}`);
  }

  if (items.length < 2) {
    console.log(`Only ${items.length} dated page(s); nothing to sort.`);
    return;
  }

  items.sort((a, b) => {
    if (a.date === b.date) return a.title.localeCompare(b.title);
    return ascending ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date);
  });

  console.log(`Found ${items.length} dated page(s). Order (top→bottom):`);
  items.forEach((item, index) => {
    console.log(`  ${String(index + 1).padStart(3, ' ')}. ${item.date}  ${item.title}`);
  });

  if (dryRun) {
    console.log('\n(dry-run) No pages moved.');
    return;
  }

  const { ok, status, body: temp } = await jf(`${API}/pages`, {
    method: 'POST',
    body: JSON.stringify({
      parent: { type: 'page_id', page_id: parentPageId },
      properties: { title: { title: [{ text: { content: '⏳ sort temp' } }] } }
    })
  });
  if (!ok) throw new Error(`create temp ${status}: ${JSON.stringify(temp).slice(0, 200)}`);
  const tempId = temp.id;
  console.log(`\n📦 temp container: ${tempId}`);

  let completed = false;
  try {
    console.log('Moving pages into temp...');
    for (const item of items) {
      await moveTo(item.id, tempId);
      await sleep(350);
    }

    console.log('Moving pages back in date order...');
    let moved = 0;
    for (const item of items) {
      await moveTo(item.id, parentPageId);
      moved++;
      if (moved % 10 === 0 || moved === items.length) {
        console.log(`  ✅ ${moved}/${items.length}`);
      }
      await sleep(350);
    }
    completed = true;
  } finally {
    if (completed) {
      await archive(tempId);
      console.log('🧹 removed temp container');
    } else {
      console.log(`⚠️  sort incomplete; temp container ${tempId} left for recovery on the next run.`);
    }
  }

  console.log('\n✅ Sort complete — newest digest on top.');
})().catch(err => {
  console.error('❌', err.message);
  process.exit(1);
});
