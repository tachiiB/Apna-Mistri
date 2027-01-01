// From backend/: node --import tsx tests/supportRefresh.mjs
// Browser cases use test-only Playwright and Chromium (or CHROMIUM_PATH).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';
import { admin, base, db, post, tokens, until } from './providerFixture.mjs';

const inbox = 'admin/support/conversations/';
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
async function conversation(role, category, details = '') {
  const path = role === 'worker' ? 'worker/support' : 'support';
  const headers = { Authorization: 'Bearer ' + tokens[role] };
  const { id } = await post(path, { category, details }, headers);
  await post(inbox + id + '/accept', {});
  return {
    id, url: base + '/api/' + inbox + id,
    send: (text, photoUrl) => post(path + '/' + id + '/messages', { text, photoUrl }, headers),
  };
}

test('cursor reads are authenticated, ordered, bounded and isolated; read receipts stop at the displayed ID', async () => {
  const a = await conversation('customer', 'Account & profile');
  const b = await conversation('customer', 'Job-related issues');
  const first = await a.send('first', photo);
  await b.send('private');
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push((await a.send('item ' + i)).id);
  const get = async suffix => (await (await fetch(a.url + suffix, { headers: admin })).json()).data;
  assert.equal((await fetch(a.url + '?after=0')).status, 401);
  for (const invalid of ['-1', '', '1.2', '9007199254740992', '1&after=2']) {
    assert.equal((await fetch(a.url + '?after=' + invalid, { headers: admin })).status, 400);
  }
  const batch = await get('?after=' + first.id);
  assert.equal(batch.more, true);
  assert.ok(batch.messages.every(m => !m.photoUrl && m.conversationId === a.id));
  const rest = await get('?after=' + batch.messages.at(-1).id);
  assert.deepEqual([...batch.messages, ...rest.messages].map(m => m.id), ids);
  assert.deepEqual((await get('?after=' + ids.at(-1))).messages, []);
  const bad = await fetch(a.url + '/read', {
    method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ through: -1 }),
  });
  assert.equal(bad.status, 400);
  await post(inbox + a.id + '/read', { through: first.id });
  const all = (await get('')).messages;
  assert.equal(all[0].photoUrl, photo);
  assert.ok(all[0].readAt && all.slice(1).every(m => !m.readAt));
  await post(inbox + a.id + '/read', {});
  assert.ok((await get('')).messages.every(m => m.readAt));
});

let browser;
after(async () => { await browser?.close(); });

async function openThread(t, role, id) {
  const { chromium } = createRequire(import.meta.url)('playwright');
  browser ??= await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(8000);
  await page.context().addCookies(admin.Cookie.split('; ').map(pair => {
    const [name, value] = pair.split('=');
    return { name, value, url: base };
  }));
  await page.goto(base + '/admin/');
  await page.click('[data-view="support"]');
  await page.click('[data-support-audience="' + role + '"]');
  await page.click('[data-support-conversation="' + id + '"]');
  await page.locator('.support-message-list').waitFor();
  return page;
}

for (const role of ['customer', 'worker']) {
  test(role + ' replies appear once without reopening, including photos, with the draft and scroll intact', async t => {
    const chat = await conversation(role, 'Other');
    const page = await openThread(t, role, chat.id);
    const draft = page.locator('[data-support-reply] textarea');
    const list = page.locator('.support-message-list');
    if (role === 'customer') {
      await draft.fill('Please explain');
      await page.click('[data-support-reply] button');
      await page.locator('.support-thread-header .status-waiting').waitFor();
    }
    await draft.fill('unsent reply');
    await draft.evaluate(el => el.setSelectionRange(2, 5));
    const requests = [];
    page.on('request', r => requests.push(r.url()));
    const text = role + ' <caption>';
    await chat.send(text, photo);
    await list.getByText(text, { exact: true }).waitFor();
    await list.locator('img').evaluate(img => img.decode());
    assert.equal(await page.locator('.support-conversation.is-selected .support-preview').textContent(), text);
    assert.equal(await page.locator('.support-thread-header .status-badge').textContent(), 'Open');
    assert.equal(await list.locator('caption').count(), 0);
    assert.ok(requests.every(url => url.startsWith(chat.url + '?after=') || url === chat.url + '/read'));
    assert.equal(await list.locator('img').count(), 1);
    const largePhoto = await page.evaluate(() => document.createElement('canvas').toDataURL());
    for (let n = 0; n < 12; n++) await chat.send('scroll ' + n, n === 11 ? largePhoto : undefined);
    await list.getByText('scroll 11', { exact: true }).waitFor();
    await list.locator('img').last().evaluate(img => img.decode());
    assert.equal(await list.locator('.support-message p').filter({ hasText: /^scroll / }).count(), 12);
    assert.ok(await list.evaluate(el => el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 2));
    await list.evaluate(el => { el.scrollTop = 0; });
    const last = await chat.send('another reply', largePhoto);
    await list.getByText('another reply', { exact: true }).waitFor();
    await list.locator('img').last().evaluate(img => img.decode());
    assert.equal(await list.evaluate(el => el.scrollTop), 0);
    assert.equal(await list.getByText(text, { exact: true }).count(), 1);
    assert.deepEqual(await draft.evaluate(el => [el.value, el === document.activeElement, el.selectionStart, el.selectionEnd]),
      ['unsent reply', true, 2, 5]);
    const table = role === 'worker' ? 'worker_support_messages' : 'support_messages';
    await until(() => db.prepare('SELECT read_at FROM ' + table + ' WHERE id=?').get(last.id).read_at, 'read receipt');
  });
}

test('a slow request cannot overlap or leak into the next inbox; hidden tabs pause and catch up', async t => {
  const old = await conversation('customer', 'Safety & security');
  const next = await conversation('worker', 'Safety & security');
  const page = await openThread(t, 'customer', old.id);
  let release, hits = 0;
  const held = new Promise(resolve => { release = resolve; });
  await page.route(url => url.href.startsWith(old.url + '?after='), async route => {
    hits++;
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  const sent = await old.send('old inbox');
  await until(() => hits === 1, 'first poll');
  await page.waitForTimeout(2750);
  assert.equal(hits, 1);
  await page.click('[data-support-audience="worker"]');
  await page.click('[data-support-conversation="' + next.id + '"]');
  await page.locator('[data-support-reply="' + next.id + '"]').waitFor();
  release();
  const visibility = hidden => page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  const polls = [];
  page.on('request', r => { if (r.url().includes('?after=')) polls.push(r.url()); });
  await visibility(true);
  await next.send('new inbox');
  await page.waitForTimeout(2750);
  assert.deepEqual(polls, []);
  await visibility(false);
  const list = page.locator('.support-message-list');
  await list.getByText('new inbox').waitFor();
  assert.equal(await list.getByText('old inbox').count(), 0);
  assert.equal(db.prepare('SELECT read_at FROM support_messages WHERE id=?').get(sent.id).read_at, null);
  assert.deepEqual(polls, [next.url + '?after=0']);
});

test('temporary failure retries; read-only viewing never sends a receipt or reply; closing stops polling', async t => {
  const chat = await conversation('worker', 'App & technical issues', 'initial');
  const role = db.prepare('UPDATE admin_users SET role=? WHERE email=?');
  role.run('support', process.env.ADMIN_EMAIL);
  t.after(() => role.run('admin', process.env.ADMIN_EMAIL));
  const page = await openThread(t, 'worker', chat.id);
  let polls = 0;
  const writes = [];
  page.on('request', r => { if (r.method() !== 'GET') writes.push(r.url()); });
  await page.route(url => url.href.startsWith(chat.url + '?after='), route => {
    polls++;
    return polls === 1 ? route.fulfill({ status: 503, json: {} }) : route.continue();
  });
  const msg = await chat.send('retry once');
  const list = page.locator('.support-message-list');
  await list.getByText('retry once').waitFor({ timeout: 14000 });
  assert.equal(polls, 2);
  assert.equal(await page.locator('[data-support-reply]').count(), 0);
  assert.equal(db.prepare('SELECT read_at FROM worker_support_messages WHERE id=?').get(msg.id).read_at, null);
  role.run('admin', process.env.ADMIN_EMAIL);
  const closed = await fetch(chat.url, {
    method: 'PATCH', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'closed' }),
  });
  assert.equal(closed.status, 200);
  await page.locator('.support-thread-header .status-closed').waitFor();
  const stopped = polls;
  await page.waitForTimeout(2750);
  assert.equal(polls, stopped);
  assert.deepEqual(writes, []);
});
