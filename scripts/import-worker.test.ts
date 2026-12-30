import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completeEmailFields, decodeEmail, resolveEmailTag, type FieldValues } from '@inbox/schema';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';
import { expect, test, vi } from 'vitest';
import { submit, worker, type SourceMail } from './import';
import { labelMap, readMbox, scanCounts } from './mbox';

test('a local Worker registers the upload with miloa and reports a duplicate separately', { timeout: 20_000 }, async () => {
  const bundle = await build({
    entryPoints: ['packages/worker/src/index.ts'], bundle: true, format: 'esm',
    platform: 'neutral', external: ['cloudflare:*'], write: false,
  });
  const id = (n: number) => String(n).padStart(26, '0');
  let sequence = 0;
  const tag = { id: id(0), kind: 'tag', fields: completeEmailFields([], () => id(++sequence)) } as const;
  const ids = resolveEmailTag(tag);
  const mailbox = 'inbox@example.com';
  const outlook = 'original@example.com';
  const entries: FieldValues[] = [];
  const local = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0]!.text, compatibilityDate: '2026-11-27',
    durableObjects: { INBOX: { className: 'Inbox', useSQLite: true } }, r2Buckets: ['RAW'],
    bindings: {
      ADMIN_TOKEN: 'test', MILOA_API_URL: 'https://api.example.com', MILOA_WORKSPACE_ID: id(1), MILOA_TOKEN: 'test',
      EMAIL_IDS: ids, INBOX_CONFIG: { accounts: [
        { name: 'Test', address: mailbox, recipients: [mailbox] },
        { name: 'Original', address: outlook, recipients: [outlook] },
      ], rules: [] },
    },
    async outboundService(request) {
      const path = new URL(request.url).pathname;
      if (path.endsWith('/tags/' + tag.id)) return Response.json(tag);
      if (path.endsWith('/entries')) {
        const entry = await request.json() as { field_values: FieldValues };
        entries.push(entry.field_values);
        return Response.json({ id: id(100) });
      }
      return new Response(null, { status: 400 });
    },
  }));
  const dir = await mkdtemp(join(tmpdir(), 'worker-mbox-'));
  try {
    const url = await local.ready;
    const client = worker(url.href, 'test');
    const path = join(dir, 'input.mbox');
    await writeFile(path, ['one', 'two'].map(value => `From 123@example.com Wed Jan 1 00:00:00 +0000 2025
From: sender@example.com
Resent-From: original@example.com
Date: Wed, 1 Jan 2025 00:00:00 +0000
Subject: test
X-Example: ${value}
X-Gmail-Labels: Inbox,Unread,Starred
Message-ID: <same@example.com>


`).join(''));
    const messages = readMbox(path, scanCounts(), labelMap(), false);
    const upload = await submit(messages, mailbox, 'source', client, 2, () => {});
    expect(upload).toEqual({ sent: 2, failed: 0, existing: 0 });
    await vi.waitFor(() => expect(entries).toHaveLength(1), { timeout: 5000 });
    expect(decodeEmail(entries[0]!, ids)).toMatchObject({ subject: 'test', read: false, starred: true });
    expect(await client.status(mailbox)).toEqual({ done: 1, duplicate: 1, queued: 0, failed: 0, importUntil: null });
    async function* original(): AsyncGenerator<SourceMail> {
      yield {
        id: 'immutable-id', direction: 'Inbound', receivedAt: 1,
        flags: { read: true, starred: false, archived: true },
        raw: async () => Buffer.from('From: sender@example.com\r\nDate: Wed, 1 Jan 2025 00:00:00 +0000\r\nMessage-ID: <same@example.com>\r\n\r\n'),
      };
    }
    const second = worker(url.href, 'test');
    expect(await submit(original(), outlook, 'source', second, 1, () => {})).toMatchObject({ sent: 1 });
    await vi.waitFor(async () => {
      expect(await worker(url.href, 'test').status(outlook)).toMatchObject({ done: 0, duplicate: 1, queued: 0 });
    });
    expect(entries).toHaveLength(1);
  } finally {
    await local.dispose();
    await rm(dir, { recursive: true });
  }
});
