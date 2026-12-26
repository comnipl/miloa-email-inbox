import assert from 'node:assert/strict';
import { test } from 'node:test';
import { miloaPlugin } from '@comnipl/miloa-plugin-sdk/vite';
import { chromium, firefox, webkit } from 'playwright';
import type { Frame } from 'playwright';
import { build } from 'vite';
import { openPlugin } from './host';

await build({
  configFile: false,
  plugins: [miloaPlugin({ entry: 'src/html-email/browser/fixture.tsx' })],
  build: { outDir: 'dist/browser' },
});

const message = `<!doctype html><html lang="en" dir="ltr" class="order" style="font-size:17px">
  <style><!-- .order a:link{color:rgb(40, 50, 60)} a[href]{text-decoration:none} --></style>
  <style>body{color:rgb(25, 30, 35)} .banner{height:100vh!important;background:url(http://images.test/css)}</style>
  <link rel="stylesheet" href="https://images.test/style"><base href="https://images.test">
  <meta name="description" content="mail">
  <body style="height:100vh">
  <script>document.body.textContent = 'unexpected'</script>
  <iframe></iframe><object></object><embed><svg></svg><math></math>
  <form><input><button></button><select><optgroup></optgroup></select>
    <label></label><fieldset><legend></legend></fieldset></form>
  <div class="banner"><img alt="Logo" style="display:block" src="cid:logo%40example.test" srcset="cid:missing 1x" usemap="#logo-map"
    onload="document.body.textContent='unexpected'" width="40" height="40"></div>
  <a href="https://example.test/outer"><map name="logo-map"><area shape="rect" coords="0,0,40,40" href="ftp://files.test/order"></map></a>
  <div style="height:60px;min-height:100vh;background:url('http://images.test/a (1).png')">
    <img width="10" height="10" src="http://images.test/image">
    <img width="10" height="10" srcset="http://images.test/size,http:srcset 1x" style='background:image-set("http://images.test/set" 1x)'>
    <a href="https://example.test/order"><b>Order</b></a>
    <a href="calendar:private">Calendar</a>
    <a href="javascript:alert(1)">Invalid</a><a href="/relative">Relative</a>
  </div>`;

async function checkBundle(outer: Frame) {
  const events = await outer.evaluate(() => new Promise<string[]>(resolve => {
    const frame = document.createElement('iframe');
    frame.sandbox.add('allow-scripts');
    const events: string[] = [];
    window.addEventListener('message', ({source, data}) => {
      if (!source || source !== frame.contentWindow) return;
      events.push(data.type);
      if (data.type === 'email:ready') {
        source.postMessage({ type: 'email:render', html: '<p>Test</p>', images: [] }, '*');
      } else {
        resolve(events);
      }
    });
    frame.srcdoc = '<!doctype html><html data-email><body>' + document.scripts[1]!.outerHTML;
    document.body.append(frame);
  }));
  assert.deepEqual(events, ['email:ready', 'email:height']);
}

async function checkMessage(outer: Frame) {
  await outer.locator('textarea').fill(message);
  await outer.locator('iframe').waitFor();
  await outer.getByText('ready', { exact: true }).waitFor();
  const inner = outer.childFrames()[0]!;
  const frame = outer.locator('iframe');
  const logo = inner.getByAltText('Logo');
  await logo.evaluate((img: HTMLImageElement) => img.decode());
  assert.equal(await logo.evaluate((img: HTMLImageElement) => img.naturalWidth), 1);
  const forbidden = 'script, [onload], iframe, object, embed, link, base, meta[name], form, input, button, '
    + 'optgroup, legend, label, svg, math, [href]:not([href="#"])';
  assert.equal(await inner.locator(forbidden).count(), 0);
  assert.equal(await inner.locator('body').evaluate(el => getComputedStyle(el).color), 'rgb(25, 30, 35)');
  assert.notEqual(await outer.locator('body').evaluate(el => getComputedStyle(el).color), 'rgb(25, 30, 35)');
  assert.equal(await frame.evaluate(el => el.clientHeight), 100);
  assert.equal(await logo.getAttribute('srcset'), null);
  assert.equal(await inner.locator('html[lang=en][dir=ltr].order').evaluate(el => getComputedStyle(el).fontSize), '17px');
  const order = inner.getByRole('link', { name: 'Order' });
  assert.deepEqual(await order.evaluate(el => [getComputedStyle(el).color, getComputedStyle(el).textDecorationLine]),
    ['rgb(40, 50, 60)', 'none']);
  await order.click();
  await order.click({ button: 'middle' });
  await order.press('Enter');
  const box = await logo.boundingBox();
  assert.ok(box);
  await outer.page().mouse.click(box.x + 10, box.y + 10);
  await inner.getByText('Calendar').click();
  await inner.getByText('Invalid').click();
  await inner.getByText('Relative').click();
  await inner.evaluate(() => {
    parent.postMessage({ type: 'email:link', url: 'file:///invalid' }, '*');
    parent.postMessage({ type: 'email:height', height: -1 }, '*');
    document.body.style.paddingBottom = '24px';
  });
  await outer.evaluate(() => window.postMessage({ type: 'email:link', url: 'https://wrong.test' }, '*'));
  await outer.waitForFunction(() => document.querySelector('iframe')?.clientHeight === 124);
  assert.deepEqual(JSON.parse(await outer.locator('pre').innerText()), [
    { url: 'https://example.test/order' }, { url: 'https://example.test/order' },
    { scheme: 'ftp' }, { scheme: 'calendar' },
  ]);
}

async function checkMovedMessage(outer: Frame) {
  await outer.locator('textarea').fill(`<style>/* <td> */ p{--cell:1}</style>
    <style><!-- .other{} --> p{--trailing:2}</style>
    <style><!-- .other{} --> <!-- p{--second:3} --></style>
    <style>.icon{background:url("data:image/svg+xml,<svg/>")} p{--icon:4}</style>
    <style>@media(width<800px){p{--narrow:5}} p::after{content:"<3 -->"}</style>
    <p>Moved message</p>`);
  const frame = outer.frameLocator('iframe');
  const paragraph = frame.getByText('Moved message');
  await paragraph.waitFor();
  await outer.getByText('ready', { exact: true }).waitFor();
  await outer.locator('iframe').evaluate(el => {
    const container = el.parentElement!;
    container.parentElement!.insertBefore(container, container.previousSibling);
  });
  const values = await paragraph.evaluate(el => {
    const style = getComputedStyle(el);
    return ['cell', 'trailing', 'second', 'icon', 'narrow'].map(key => style.getPropertyValue('--' + key).trim());
  });
  assert.deepEqual(values, ['1', '2', '3', '4', '5']);
  assert.equal(await paragraph.evaluate(el => getComputedStyle(el, '::after').content), '"<3 -->"');
  await outer.getByText('ready', { exact: true }).waitFor();
  await outer.locator('textarea').fill('');
  await outer.locator('iframe').waitFor({ state: 'detached' });
}

async function checkHiddenMessage(outer: Frame) {
  const hidden = await outer.addStyleTag({ content: 'iframe { display:none!important }' });
  await outer.locator('textarea').fill('<html dir="rtl" lang="ar"><body><div style="width:1200px;height:200px">Wide</div></body></html>');
  await outer.getByText('ready', { exact: true }).waitFor({ state: 'attached' });
  await hidden.evaluate(el => el.parentNode!.removeChild(el));
  const inner = outer.childFrames()[0]!;
  await inner.waitForFunction(() => document.documentElement.clientHeight === 200);
  assert.equal(await inner.locator('body').evaluate(el => getComputedStyle(el).direction), 'rtl');
  await outer.locator('textarea').fill('');
  await outer.locator('iframe').waitFor({ state: 'detached' });
}

for (const engine of [chromium, firefox, webkit]) {
  await test(engine.name(), { timeout: 60_000 }, async t => {
    const browser = await engine.launch(engine === chromium ? { ignoreDefaultArgs: ['--hide-scrollbars'] } : {});
    t.after(() => browser.close());
    for (const external of [false, true]) {
      const production = await browser.newPage();
      const plugin = await openPlugin(production, 'dist/email-inbox.miloaplugin', external);
      await checkBundle(plugin.outer);
      await production.close();

      const page = await browser.newPage();
      const { outer, requests } = await openPlugin(page, 'dist/browser/email-inbox.miloaplugin', external);
      await checkHiddenMessage(outer);
      await checkMovedMessage(outer);
      await checkMessage(outer);
      assert.deepEqual(requests, []);
      const previous = outer.childFrames()[0]!;
      await outer.getByRole('button').click();
      await outer.getByText('ready', { exact: true }).waitFor();
      assert.ok(previous.isDetached());
      const inner = outer.childFrames()[0]!;
      await inner.waitForFunction(() => [...document.images].every(img => img.complete));
      assert.deepEqual(requests.sort(), external ? [
        'https://images.test/a%20(1).png', 'https://images.test/css', 'https://images.test/image',
        'https://images.test/set', 'https://images.test/size,http:srcset',
      ] : []);
      await inner.evaluate(() => {
        document.body.style.paddingBottom = '50000px';
      });
      await outer.waitForFunction(() => document.querySelector('iframe')?.clientHeight === 32_768);
      await inner.evaluate(() => parent.postMessage({ type: 'email:error' }, '*'));
      await outer.getByText('error', { exact: true }).waitFor();
      assert.deepEqual(outer.childFrames(), []);
      await page.close();
    }
  });
}
