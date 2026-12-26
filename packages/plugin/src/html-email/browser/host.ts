import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Page } from 'playwright';

// comnipl/miloa api/src/http/pluginFrame.ts @ 2587d22
const watchdog = "(function(){var x=/(chrome|moz|safari-web|ms-browser)-extension:\\/\\//,s=function(m){try{parent.postMessage({type:'miloa:frame-error',message:String(m)},'*')}catch(e){}};addEventListener('error',function(e){if(x.test(String(e.filename))||(e.error&&x.test(String(e.error.stack))))return;s(e.message)});addEventListener('unhandledrejection',function(e){var r=e.reason;if(r&&x.test(String(r.stack)))return;s(r)})})()";
const deniedFeatures = [
  'accelerometer', 'attribution-reporting', 'autoplay', 'browsing-topics', 'camera', 'compute-pressure', 'display-capture',
  'encrypted-media', 'fullscreen', 'gamepad', 'geolocation', 'gyroscope', 'hid', 'identity-credentials-get', 'idle-detection',
  'join-ad-interest-group', 'local-fonts', 'magnetometer', 'microphone', 'midi', 'otp-credentials', 'payment', 'picture-in-picture',
  'private-aggregation', 'publickey-credentials-create', 'publickey-credentials-get', 'run-ad-auction', 'screen-wake-lock', 'serial',
  'shared-storage', 'storage-access', 'usb', 'window-management', 'xr-spatial-tracking',
].map(feature => `${feature}=()`).join(', ');

const host = 'https://app.test/';
const plugin = 'https://frame.test/';
const app = (init: object) => `<!doctype html><script>
  window.addEventListener('message', ({data, source}) => {
    if (data.type !== 'miloa:frame-ready') return;
    const channel = new MessageChannel();
    if (window.request) {
      window.notify = () => channel.port1.postMessage({v:data.protocol_version.major,kind:'event',
        name:'watch_changed',payload:{watch_id:'mail',entry_ids:null}});
      window.configure = config => channel.port1.postMessage({v:data.protocol_version.major,kind:'event',
        name:'config_changed',payload:{config}});
      channel.port1.onmessage = async ({data: {v,id,method,params}}) => {
        const response = {v,id,kind:'response'};
        try {
          const result = await window.request(method,params);
          if (method === 'files.read') result.data = new Uint8Array(result.data).buffer;
          channel.port1.postMessage({...response,ok:true,result});
        } catch (error) {
          channel.port1.postMessage({...response,ok:false,error:{code:error.message==='permission_denied'?'permission_denied':'api_error',message:error.message}});
        }
      };
    }
    source.postMessage({type:'miloa:init',payload:{
      protocol_version:data.protocol_version, plugin_id:'email-inbox', view_id:null, mode:'view',
      theme:'light', base_filter:null, base_sort:null, granted_permissions:{api:[]}, ...${JSON.stringify(init)}
    }}, '*', [channel.port2]);
  });
</script><iframe sandbox="allow-scripts" width="760" height="900" src="${plugin}"></iframe>`;

function frame(path: string, external: boolean) {
  const { code, style } = JSON.parse(readFileSync(path, 'utf8'));
  const hash = (js: string) => `'sha256-${createHash('sha256').update(js).digest('base64')}'`;
  const policy = [
    "default-src 'none'",
    `script-src ${hash(watchdog)} ${hash(code)}`,
    "style-src 'unsafe-inline'",
    'img-src data: blob:' + (external ? ' https:' : ''),
    'media-src blob:',
    'font-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    'frame-ancestors https://app.test',
    'sandbox allow-scripts',
  ].join('; ');
  const css = style === null ? '' : `<style>${style}</style>`;
  return {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': policy + ", script-src 'unsafe-inline'",
      'connection-allowlist': external ? '("https://*:*/*");redirects=allow' : '()',
      'permissions-policy': deniedFeatures + (external ? ', local-network-access=(), local-network=(), loopback-network=()' : ''),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'private, no-store',
      'x-dns-prefetch-control': 'off',
    },
    body: `<!doctype html><html><head><meta charset="utf-8">${css}</head><body><div id="root"></div><script>${watchdog}</script><script>${code}</script></body></html>`,
  };
}

export async function openPlugin(page: Page, path: string, external: boolean, init: object = {}) {
  const requests: string[] = [];
  await page.route(/^https?:/, route => {
    const url = route.request().url();
    if (url === host) return route.fulfill({ contentType: 'text/html', body: app(init) });
    if (url === plugin) return route.fulfill(frame(path, external));
    requests.push(url);
    return route.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64') });
  });
  await page.goto(host);
  return { outer: page.frame({ url: plugin })!, requests };
}
