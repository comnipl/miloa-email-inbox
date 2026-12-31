import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { CountEntries, SearchEntries, UpdateEntry } from '@comnipl/miloa-plugin-contract';
import { chromium, firefox, webkit, type BrowserType } from 'playwright';
import { ids, message, tag, TestHost } from '../../data/testHost';
import { openPlugin } from './host';
import manifest from '../../../manifest.json' with { type: 'json' };

async function inbox(t: TestContext, host: TestHost, engine: BrowserType = chromium, config?: object,
  { text = 'See https://example.test/my-order?id=1.', failText = false, permissions = manifest.permissions } = {}) {
  const browser = await engine.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const reads: string[] = [];
  let opened!: (url: string) => void;
  const link = new Promise<string>(resolve => { opened = resolve; });
  const html = Array.from(new TextEncoder().encode('<p>Readable now</p><img src="https://images.test/pixel">'));
  const plain = Array.from(new TextEncoder().encode(text));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.exposeFunction('request', async (method: string, params: SearchEntries & CountEntries & {
    file_ids: string[]; file_id: string; id: string; update: UpdateEntry; url: string;
  }) => {
    switch (method) {
      case 'tags.list': return [tag];
      case 'ui.open_url': opened(params.url); return null;
      case 'events.watch': return { watch_id: 'mail' };
      case 'entries.counts': return { total: await host.count(params) };
      case 'entries.get': return host.get(params.id);
      case 'entries.search': return host.search(params);
      case 'entries.update': await host.update(params.id, params.update); return null;
      case 'files.get': return { files: Object.fromEntries(params.file_ids.map(id =>
        [id, id === ids.fields.textBody
          ? { filename: 'body.txt', status: 'ready', size: plain.length, content_type: 'text/plain' }
          : { filename: 'message.html', status: 'ready', size: html.length, content_type: 'text/html' }])) };
      case 'files.read': {
        reads.push(params.file_id);
        if (params.file_id === ids.fields.rawEml) throw new Error('api_error');
        const isText = params.file_id === ids.fields.textBody;
        if (isText && failText) {
          failText = false;
          throw new Error('api_error');
        }
        await gate;
        return { data: isText ? plain : html };
      }
      default: return null;
    }
  });
  const { outer, requests } = await openPlugin(page, 'dist/email-inbox.miloaplugin', true,
    { granted_permissions: permissions, config });
  return { outer, requests, page, reads, release, link };
}

await test('the list, reader and deletion dialog show the subject even with a custom title', async t => {
  const host = new TestHost([message(1, { subject: 'Meeting notes', read: true }, { title: 'Custom title' })]);
  const { outer } = await inbox(t, host);
  await outer.getByRole('checkbox', { name: 'Select Meeting notes' }).waitFor();
  await outer.locator('.summary').getByText('Meeting notes').click();
  await outer.getByRole('heading', { name: 'Meeting notes', exact: true }).waitFor();
  await outer.getByRole('button', { name: 'Delete', exact: true }).click();
  await outer.getByRole('dialog').getByText('“Meeting notes”', { exact: false }).waitFor();
  assert.equal(await outer.getByText('Custom title').count(), 0);
});

await test('changing the default list in the view settings updates an open view', async t => {
  const host = new TestHost([message(1, { threadId: 'conversation' }), message(2, { threadId: 'conversation' })]);
  const { outer, page } = await inbox(t, host);
  await outer.locator('.summary').getByText('Subject 2').waitFor();
  assert.equal(await outer.locator('.summary').count(), 1);
  await page.evaluate(() => Reflect.get(window, 'configure')({ mode: 'messages' }));
  await outer.locator('.summary').getByText('Subject 1').waitFor();
  assert.equal(await outer.locator('.summary').count(), 2);
});

await test('times use the 24-hour clock without padding the hour', async t => {
  const receivedAt = new Date();
  receivedAt.setHours(0, 5, 0, 0);
  const { outer } = await inbox(t, new TestHost([message(1, { receivedAt: receivedAt.toISOString() })]));
  await outer.locator('.summary').getByText('0:05', { exact: true }).waitFor();
});

await test('only opened HTML is rendered and only readable messages are marked read', async t => {
  const threadId = 'conversation';
  const host = new TestHost([
    message(1, { threadId, htmlBody: ids.fields.to }),
    message(2, { threadId, to: ['reader@example.test'], htmlBody: ids.fields.cc }),
    message(3, { htmlBody: ids.fields.rawEml, textBody: ids.fields.textBody }),
  ]);
  const { outer, requests, page, reads, release, link } = await inbox(t, host);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const checkbox = outer.getByRole('checkbox').first();
  await checkbox.click();
  for (const selector of ['button.check', '.summary']) {
    assert.equal(await outer.locator(selector).first().evaluate(el => getComputedStyle(el).transitionDuration), '0s');
  }
  assert.equal(await outer.locator('.scroll').evaluate(el => el.scrollTop), 0);
  await outer.getByRole('button', { name: 'End selection' }).click();
  await outer.getByText('Subject 2').click();
  await outer.getByText('Loading email').waitFor();
  assert.deepEqual(host.writes, []);
  assert.deepEqual(requests, []);
  assert.equal(outer.childFrames().length, 0);
  release();
  await outer.frameLocator('iframe').getByText('Readable now').waitFor();
  await outer.locator('.folder small').getByText('2').waitFor();
  await outer.getByText('to reader@example.test').waitFor();
  assert.deepEqual(reads, [ids.fields.cc]);
  assert.deepEqual(host.writes, ['2']);
  assert.equal(host.data[1]?.field_values[ids.fields.read]?.value, true);
  host.data.push(message(4, { threadId, htmlBody: ids.fields.snippet }, { created_at: new Date().toISOString() }));
  await page.evaluate(() => Reflect.get(window, 'notify')());
  await outer.getByText('1 new email').waitFor();
  await outer.locator('.reader .collapsed').nth(1).waitFor();
  assert.deepEqual(reads, [ids.fields.cc]);
  assert.deepEqual(host.writes, ['2']);
  assert.equal(outer.childFrames().length, 1);
  await outer.getByText('1 new email').click();
  await outer.locator('.summary').getByText('Subject 4').waitFor();
  assert.deepEqual(reads, [ids.fields.cc]);
  await outer.frameLocator('iframe').getByText('Readable now').click();
  await page.keyboard.press('j');
  await outer.getByText('Couldn’t show the HTML version').waitFor();
  assert.deepEqual(requests, ['https://images.test/pixel']);
  assert.deepEqual(host.writes, ['2']);
  await outer.getByText('Show plain text').click();
  assert.equal(await outer.locator('.plain').textContent(), 'See https://example.test/my-order?id=1.');
  await outer.getByRole('link', { name: 'https://example.test/my-order?id=1', exact: true }).click();
  assert.equal(await link, 'https://example.test/my-order?id=1');
  await outer.locator('.folder small').getByText('2').waitFor();
  assert.deepEqual(host.writes, ['2', '3']);
});

await test('plain text stays unread through failure and retry until the file is readable', async t => {
  const host = new TestHost([message(1, { textBody: ids.fields.textBody }, { body: 'Personal notes' })]);
  const text = '日\\* ::file[name]\n:entry{#id}';
  const { outer, reads, release } = await inbox(t, host, chromium, undefined, { text, failText: true });
  await outer.getByText('Subject 1').click();
  await outer.getByText('Couldn’t load plain text').waitFor();
  assert.deepEqual(host.writes, []);
  await outer.getByText('Try again').click();
  await outer.getByText('Loading email').waitFor();
  assert.deepEqual(host.writes, []);
  release();
  assert.equal(await outer.locator('.plain').textContent(), text);
  await outer.locator('.row:not(.unread) .summary').waitFor();
  assert.deepEqual(reads, [ids.fields.textBody, ids.fields.textBody]);
  assert.deepEqual(host.writes, ['1']);
});

for (const denied of [true, false]) {
  await test(denied ? 'no file permission' : 'no text file', async t => {
    const host = new TestHost([message(1, denied ? { textBody: ids.fields.textBody } : {}, { body: 'Personal notes' })]);
    const permissions = { ...manifest.permissions, api: manifest.permissions.api.filter(p => !denied || p !== 'files:read') };
    const { outer, reads } = await inbox(t, host, chromium, undefined, { permissions });
    await outer.getByText('Subject 1').click();
    await outer.getByText(denied ? 'File read permission required' : 'No plain text available').waitFor();
    assert.equal(await outer.getByText('Personal notes').count(), 0);
    assert.deepEqual(reads, []);
    assert.deepEqual(host.writes, []);
  });
}

await test('keyboard actions follow the open row after selection and keep its position after archive', async t => {
  const host = new TestHost(Array.from({ length: 8 }, (_, i) => message(i + 1, { read: true })));
  const { outer, page } = await inbox(t, host);
  await outer.getByText('Subject 4').click();
  await outer.getByRole('checkbox').first().click();
  await outer.getByRole('button', { name: 'End selection' }).click();
  await page.keyboard.press('e');
  await outer.getByText('Email archived').waitFor();
  assert.deepEqual(host.writes, ['4']);
  await page.keyboard.press('j');
  await outer.getByRole('heading', { name: 'Subject 3' }).waitFor();
  await page.keyboard.press('/');
  await outer.locator('.summary').first().click();
  await page.keyboard.press('/');
  await outer.locator('input[aria-label="Search emails"]:focus').waitFor();
});

await test('a filtered-out message stays live and a workspace denial has a specific reason', async t => {
  const host = new TestHost([message(1, { read: true, starred: true })]);
  const update = host.update.bind(host);
  let saved!: () => void;
  const restored = new Promise<void>(resolve => { saved = resolve; });
  host.update = async (id, patch) => {
    await update(id, patch);
    if (host.writes.length === 2) saved();
  };
  const { outer, page } = await inbox(t, host, chromium, { mode: 'messages' });
  const button = (name: string) => outer.getByRole('button', { name, exact: true });
  await button('Mailbox').click();
  await button('Starred').click();
  await outer.getByText('Subject 1').click();
  await button('Unstar email').click();
  await outer.getByText('No emails in Starred').waitFor();
  await button('Star email').waitFor();
  await page.keyboard.press('s');
  await outer.locator('.summary').getByText('Subject 1').waitFor();
  await restored;
  assert.deepEqual(host.writes, ['1', '1']);
  assert.equal(host.data[0]?.field_values[ids.fields.starred]?.value, true);
  host.beforeWrite = async () => { throw new Error('insufficient permission'); };
  await button('Archive').click();
  await outer.getByText('You don’t have permission to edit them.').waitFor();
  host.data = [];
  await page.evaluate(() => Reflect.get(window, 'notify')());
  await outer.getByText('This email is no longer available').waitFor();
});

await test('Sent shows recipients and keeps a row after an edit, and Archive lists archived mail', async t => {
  const host = new TestHost([
    message(1, { direction: 'Outbound', fromName: 'Me', to: [], cc: ['friend@example.test'] }, { archived_at: 'archived' }),
    message(2, { direction: 'Inbound', fromName: 'Shop' }, { archived_at: 'archived' }),
    message(3, { direction: 'Inbound', fromName: 'News' }),
  ]);
  const { outer } = await inbox(t, host);
  const button = (name: string) => outer.getByRole('button', { name, exact: true });
  const titles = () => outer.locator('.summary b').allTextContents();
  await outer.locator('.summary').getByText('Subject 3').waitFor();
  await button('Mailbox').click();
  await button('Sent').click();
  await outer.locator('.summary').getByText('To: friend@example.test').click();
  assert.deepEqual(await titles(), ['Subject 1']);
  await button('Star email').click();
  await outer.locator('.summary .starred').waitFor();
  assert.deepEqual(await titles(), ['Subject 1']);
  await button('Mailbox').click();
  await outer.locator('.menu').getByRole('button', { name: 'Archive', exact: true }).click();
  await outer.locator('.summary').getByText('Subject 2').waitFor();
  assert.deepEqual(await titles(), ['Subject 2', 'Subject 1']);
});

await test('filter-only empty results and keyboard date entry', async t => {
  const host = new TestHost([message(1, { read: true })]);
  const { outer, page } = await inbox(t, host);
  await outer.getByRole('button', { name: 'Search', exact: true }).click();
  await outer.getByRole('button', { name: 'Unread', exact: true }).click();
  await outer.getByText('No matches', { exact: true }).waitFor();
  host.data.push(message(2, { receivedAt: '2026-12-02T12:00:00.000Z' }));
  await outer.getByRole('button', { name: 'Date range' }).click();
  const from = outer.getByLabel('From', { exact: true });
  await from.click({ position: { x: 12, y: 8 } });
  for (const digit of '12012026') await page.keyboard.press(digit);
  assert.equal(await from.inputValue(), '2026-12-01');
  await outer.getByText('2026-12-01 – …').waitFor();
  await outer.getByText('Subject 2').waitFor();
  const dates = host.pages.filter(p => JSON.stringify(p.filter).includes('"gte"'));
  assert.equal(dates.length, 1);
  assert(JSON.stringify(dates[0]).includes(new Date('2026-12-01T00:00:00').toISOString()));
});

for (const engine of [chromium, firefox, webkit]) {
  await test(`${engine.name()} keeps keyboard focus across HTML messages and moves it to search`, async t => {
    const host = new TestHost([1, 2, 3].map(i => message(i, { read: true, htmlBody: ids.fields.htmlBody })));
    const { outer, page, release } = await inbox(t, host, engine);
    release();
    const heading = (n: number) => outer.getByRole('heading', { name: 'Subject ' + n });
    const body = outer.frameLocator('iframe').getByText('Readable now');
    await outer.getByText('Subject 3').click();
    await body.click();
    await page.keyboard.press('j');
    await heading(2).waitFor();
    await page.keyboard.press('j');
    await heading(1).waitFor();
    await body.click();
    await page.keyboard.press('/');
    const input = outer.locator('input[aria-label="Search emails"]');
    await outer.locator('.search input:focus').waitFor();
    await page.keyboard.type('subject');
    assert.equal(await input.inputValue(), 'subject');
    assert.deepEqual(host.writes, []);
    await page.locator('iframe').evaluate(el => { el.style.width = '600px'; });
    await outer.locator('[aria-label="Back to list"]').click();
    await outer.locator('.summary').first().click();
    await body.click();
    await page.keyboard.press('/');
    await outer.locator('.search input:focus').waitFor();
  });
}

await test('archive during a detail read uses the new row and advances past it in All Mail', async t => {
  const host = new TestHost([1, 2, 3].map(i => message(i, { read: true })));
  const { outer, page } = await inbox(t, host);
  await outer.getByRole('button', { name: 'Mailbox' }).click();
  await outer.getByText('All Mail', { exact: true }).click();
  await outer.getByText('Subject 3').click();
  await outer.getByRole('heading', { name: 'Subject 3' }).waitFor();
  const get = host.get.bind(host);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  host.get = async id => {
    if (id === '2') await gate;
    return get(id);
  };
  await page.keyboard.press('j');
  await outer.getByText('Loading email').waitFor();
  await page.keyboard.press('e');
  await outer.getByText('Email archived').waitFor();
  assert.deepEqual(host.writes, ['2']);
  release();
  await page.keyboard.press('j');
  await outer.getByRole('heading', { name: 'Subject 1' }).waitFor();
});

await test('exiting bulk mode keeps the scroll position and a removed tail stays navigable', async t => {
  const host = new TestHost(Array.from({ length: 25 }, (_, i) => message(i + 1, { read: true })));
  const { outer, page } = await inbox(t, host);
  await outer.locator('.summary').first().click();
  const check = outer.getByRole('checkbox');
  await check.nth(20).click();
  const scrollTop = () => outer.locator('.scroll').evaluate(el => el.scrollTop);
  const position = await scrollTop();
  assert(position > 0);
  await outer.getByRole('button', { name: 'End selection' }).click();
  assert.equal(await scrollTop(), position);
  await page.keyboard.press('Escape');
  for (const i of [22, 23, 24]) await check.nth(i).click();
  await page.keyboard.press('e');
  await outer.getByText('3 emails archived').waitFor();
  await page.keyboard.press('j');
  await outer.getByRole('heading', { name: 'Subject 4' }).waitFor();
  await page.keyboard.press('k');
  await outer.getByRole('heading', { name: 'Subject 5' }).waitFor();
});

await test('account tabs retain mailbox states and plain links end at sentence boundaries', async t => {
  const host = new TestHost([
    message(1, { read: true, textBody: ids.fields.textBody }),
    message(2, { account: 'work' }, { archived_at: 'archived' }),
  ]);
  const { outer, release } = await inbox(t, host, chromium, undefined, {
    text: '(https://example.test/a) https://example.test/b。続き https://example.test/w_(x) ' +
      '「https://example.test/c」 【https://example.test/d】 [https://example.test/q[x]] ' +
      '(see https://example.test/e.) [https://example.test/f.] ［https://example.test/g］',
  });
  release();
  await outer.getByText('Subject 1').click();
  await outer.locator('.plain').waitFor();
  assert.deepEqual(await outer.locator('.plain .link').allTextContents(),
    ['https://example.test/a', 'https://example.test/b', 'https://example.test/w_(x)',
      'https://example.test/c', 'https://example.test/d', 'https://example.test/q[x]',
      'https://example.test/e', 'https://example.test/f', 'https://example.test/g']);
  await outer.getByRole('button', { name: 'work' }).click();
  await outer.getByText('No emails in Inbox').waitFor();
});

await test('ending selection keeps search text intact and navigation in the results', async t => {
  const host = new TestHost(Array.from({ length: 8 }, (_, i) => message(i + 1, { read: true })));
  host.data.push(message(9, { read: true, subject: 'Outside results' }));
  const { outer, page } = await inbox(t, host);
  await outer.getByRole('button', { name: 'Search', exact: true }).click();
  const input = outer.getByRole('textbox', { name: 'Search emails' });
  await outer.locator('.search input:focus').waitFor();
  await page.keyboard.type('subject');
  await outer.getByText('Outside results').waitFor({ state: 'detached' });
  await outer.getByText('Subject 6').click();
  for (const [exit, next] of [['Escape', 5], ['x', 4], ['e', 3]] as const) {
    await page.keyboard.press('x');
    await outer.getByText('1 selected').waitFor();
    await page.keyboard.press(exit);
    if (exit === 'e') await outer.getByText('Email archived').waitFor();
    await input.waitFor();
    await page.keyboard.press('j');
    assert.equal(await input.inputValue(), 'subject');
    await outer.getByRole('heading', { name: 'Subject ' + next }).waitFor();
  }
  await page.keyboard.press('e');
  await outer.getByText('Select an email to read').waitFor();
  await page.keyboard.press('x');
  await outer.getByRole('checkbox', { name: 'Select Subject 2', checked: true }).waitFor();
});

await test('a new mailbox starts at the top when the open message is absent', async t => {
  const host = new TestHost(Array.from({ length: 12 }, (_, i) => message(i + 1, { read: true, starred: i % 2 === 0 })));
  const { outer, page } = await inbox(t, host);
  await outer.getByText('Subject 8').click();
  await outer.getByRole('button', { name: 'Mailbox' }).click();
  await outer.getByText('Starred', { exact: true }).click();
  await outer.locator('.summary').getByText('Subject 8').waitFor({ state: 'detached' });
  await outer.locator('.summary').getByText('Subject 11').waitFor();
  await page.keyboard.press('j');
  await outer.getByRole('heading', { name: 'Subject 11' }).waitFor();
});

await test('archiving from the reader preserves unrelated selections', async t => {
  const host = new TestHost(Array.from({ length: 8 }, (_, i) => message(i + 1, { read: true })));
  const { outer } = await inbox(t, host);
  await outer.getByText('Subject 5').click();
  for (const n of [8, 7]) await outer.getByRole('checkbox', { name: 'Select Subject ' + n }).click();
  await outer.locator('.reader').getByRole('button', { name: 'Archive' }).click();
  await outer.getByText('Email archived').waitFor();
  assert.deepEqual(host.writes, ['5']);
  assert.equal(await outer.getByRole('checkbox', { checked: true }).count(), 2);
});

await test('X reselects the same row until that row leaves the list', async t => {
  const host = new TestHost(Array.from({ length: 8 }, (_, i) => message(i + 1, { read: true })));
  const { outer, page } = await inbox(t, host);
  const checkbox = (n: number) => outer.getByRole('checkbox', { name: 'Select Subject ' + n });
  await checkbox(5).click();
  await checkbox(5).click();
  for (const key of ['x', 'Escape']) {
    await page.keyboard.press('x');
    await outer.getByText('1 selected').waitFor();
    assert(await checkbox(5).isChecked());
    await page.keyboard.press(key);
    await outer.getByRole('button', { name: 'Mailbox' }).waitFor();
  }
  await page.keyboard.press('x');
  await page.keyboard.press('e');
  await outer.getByText('Email archived').waitFor();
  assert.deepEqual(host.writes, ['5']);
  await page.keyboard.press('x');
  await outer.getByText('1 selected').waitFor();
  assert(await checkbox(4).isChecked());
});
