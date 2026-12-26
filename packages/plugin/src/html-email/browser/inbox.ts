import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CountEntries, SearchEntries, UpdateEntry } from '@comnipl/miloa-plugin-contract';
import { chromium } from 'playwright';
import { ids, message, tag, TestHost } from '../../data/testHost';
import { openPlugin } from './host';
import manifest from '../../../manifest.json' with { type: 'json' };

await test('only opened HTML is rendered and only readable messages are marked read', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const threadId = 'conversation';
  const host = new TestHost([
    message(1, { threadId, htmlBody: ids.fields.to }),
    message(2, { threadId, htmlBody: ids.fields.cc }),
    message(3, { htmlBody: ids.fields.rawEml }, { body: 'See https://example\\.test/my\\-order?id\\=1\\.' }),
  ]);
  const reads: string[] = [];
  let opened!: (url: string) => void;
  const link = new Promise<string>(resolve => { opened = resolve; });
  const html = Array.from(new TextEncoder().encode('<p>Readable now</p><img src="https://images.test/pixel">'));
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
      case 'entries.search': return host.search(params);
      case 'entries.update': await host.update(params.id, params.update); return null;
      case 'files.get': return { files: Object.fromEntries(params.file_ids.map(id =>
        [id, { filename: 'message.html', status: 'ready', size: html.length, content_type: 'text/html' }])) };
      case 'files.read':
        reads.push(params.file_id);
        if (params.file_id === ids.fields.rawEml) throw new Error('api_error');
        await gate;
        return { data: html };
      default: return null;
    }
  });
  const { outer, requests } = await openPlugin(page, 'dist/email-inbox.miloaplugin', true,
    { granted_permissions: manifest.permissions });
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
  await outer.getByText('Subject 3').click();
  await outer.getByText('Couldn’t show the HTML version').waitFor();
  assert.deepEqual(requests, ['https://images.test/pixel']);
  assert.deepEqual(host.writes, ['2']);
  await outer.getByText('Show plain text').click();
  assert.equal(await outer.locator('.plain').textContent(), 'See https://example.test/my-order?id=1.');
  await outer.getByRole('button', { name: 'https://example.test/my-order?id=1', exact: true }).click();
  assert.equal(await link, 'https://example.test/my-order?id=1');
  await outer.locator('.folder small').getByText('2').waitFor();
  assert.deepEqual(host.writes, ['2', '3']);
});
