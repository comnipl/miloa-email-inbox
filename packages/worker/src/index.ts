import { parseWorkerConfig } from '@inbox/schema';
import { receivesForwards } from './forwarding';
import { importMail } from './import';
import type { Inbox } from './inbox';
import { errorName } from './miloa';

export { Inbox } from './inbox';

export interface Env {
  RAW: R2Bucket;
  INBOX: DurableObjectNamespace<Inbox>;
  MILOA_API_URL?: string;
  MILOA_WORKSPACE_ID: string;
  MILOA_TOKEN: string;
  INBOX_CONFIG: unknown;
  EMAIL_IDS: unknown;
  FALLBACK_FORWARD_TO?: string;
  ADMIN_TOKEN?: string;
  ALERT_EMAIL?: SendEmail;
  ALERT_FROM?: string;
  ALERT_TO?: string;
}

function digest(value: string) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
}

const copyHeader = 'X-Miloa-Inbox-Copy';

async function forwardCopy(message: ForwardableEmailMessage, env: Env) {
  if (!env.FALLBACK_FORWARD_TO || message.headers.has(copyHeader)) return;
  try {
    const value = env.INBOX_CONFIG;
    const config = parseWorkerConfig(typeof value === 'string' ? JSON.parse(value) : value);
    if (receivesForwards(config, message.to)) return;
  } catch {
    console.error(JSON.stringify({ stage: 'forward', code: 'invalid_config' }));
    return;
  }
  try {
    await message.forward(env.FALLBACK_FORWARD_TO, new Headers({ [copyHeader]: '1' }));
  } catch {
    console.error(JSON.stringify({ stage: 'forward', code: 'forward_failed' }));
  }
}

export default {
  async email(message: ForwardableEmailMessage, env: Env) {
    let stage = 'store';
    try {
      const receivedAt = Date.now();
      const month = new Date(receivedAt).toISOString().slice(0, 7).replace('-', '/');
      const rawKey = `raw/${month}/${crypto.randomUUID()}.eml`;
      const rcptTo = message.to;
      const mailFrom = message.from;
      const { readable, writable } = new FixedLengthStream(message.rawSize);
      await Promise.all([
        message.raw.pipeTo(writable),
        env.RAW.put(rawKey, readable, { customMetadata: { rcptTo, mailFrom, receivedAt: String(receivedAt) } }),
      ]);
      stage = 'register';
      for (let attempt = 1; ; attempt++) {
        try {
          await env.INBOX.getByName('inbox').register({ rawKey, rcptTo, mailFrom, receivedAt });
          break;
        } catch (error) {
          if (attempt === 3) throw error;
        }
      }
    } catch (error) {
      console.error(JSON.stringify({ stage, code: errorName(error) }));
      throw new Error('ingest_failed', { cause: error });
    } finally {
      await forwardCopy(message, env);
    }
  },

  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    const status = request.method === 'GET' && url.pathname === '/status';
    const retry = request.method === 'POST' && url.pathname === '/retry';
    const reimport = request.method === 'POST' && url.pathname === '/reimport';
    const check = request.method === 'POST' && url.pathname === '/import/check';
    const ingest = request.method === 'POST' && url.pathname === '/import';
    if (!env.ADMIN_TOKEN || !(status || retry || reimport || check || ingest)) return new Response(null, { status: 404 });
    const actual = await digest(request.headers.get('Authorization') ?? '');
    if (!crypto.subtle.timingSafeEqual(actual, await digest('Bearer ' + env.ADMIN_TOKEN))) {
      return new Response(null, { status: 401 });
    }
    if (check || ingest) return importMail(request, env, check);
    const inbox = env.INBOX.getByName('inbox');
    if (status) return Response.json(await inbox.status());
    if (reimport) {
      const entry = url.searchParams.get('entry_id');
      if (!entry || !/^[0-7][0-9a-hjkmnp-tv-z]{25}$/.test(entry)) return new Response(null, { status: 400 });
      return Response.json({ queued: await inbox.reimport(entry) });
    }
    const id = url.searchParams.get('id');
    if (id !== null && (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) {
      return new Response(null, { status: 400 });
    }
    return Response.json({ retried: await inbox.retry(id === null ? undefined : Number(id)) });
  },
} satisfies ExportedHandler<Env>;
