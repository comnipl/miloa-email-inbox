import {
  IMPORT_METADATA_LENGTH, MAX_IMPORT_BYTES, MAX_IMPORT_METADATA_BYTES, parseImportCheck, parseImportMetadata,
  type ImportCheckResult, type ImportResult,
} from '@inbox/schema';
import type { Env } from './index';

const failure = (status: number) => new Response(null, { status });
const rawKey = (key: string) => `import/${key}.eml`;

async function readMetadata(body: ReadableStream<Uint8Array>, size: number) {
  const reader = body.getReader({ mode: 'byob' });
  try {
    const { value } = await reader.readAtLeast(size, new Uint8Array(size));
    if (value?.length !== size) return;
    return parseImportMetadata(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(value)));
  } finally {
    reader.releaseLock();
  }
}

export async function importMail(request: Request, env: Env, check: boolean) {
  const length = request.headers.get('Content-Length');
  if (!length || !/^\d+$/.test(length)) return failure(411);
  const body = request.body;
  if (!body || Number(length) === 0) return failure(400);
  const inbox = env.INBOX.getByName('inbox');
  let stage = 'check';
  try {
    if (check) {
      if (Number(length) > 16 * 1024) return failure(413);
      const input = await request.json().then(parseImportCheck).catch(() => undefined);
      if (!input) return failure(400);
      const found = new Set(await inbox.existing(input.keys.map(rawKey)));
      const existing = [...new Set(input.keys)].filter(key => found.has(rawKey(key)));
      return Response.json({ existing } satisfies ImportCheckResult);
    }

    const size = request.headers.get(IMPORT_METADATA_LENGTH);
    if (!size || !/^[1-9]\d*$/.test(size) || Number(size) > MAX_IMPORT_METADATA_BYTES) return failure(400);
    const bytes = Number(length) - Number(size);
    if (bytes <= 0) return failure(400);
    if (bytes > MAX_IMPORT_BYTES) return failure(413);
    const meta = await readMetadata(body, Number(size)).catch(() => undefined);
    if (!meta) return failure(400);

    const path = rawKey(meta.key);
    if (!(await inbox.existing([path])).length) {
      stage = 'store';
      const { readable, writable } = new FixedLengthStream(bytes);
      await Promise.all([
        body.pipeTo(writable),
        env.RAW.put(path, readable, { onlyIf: new Headers({ 'If-None-Match': '*' }) }),
      ]);
      stage = 'register';
      await inbox.register({
        rawKey: path, rcptTo: meta.mailbox, mailFrom: '', receivedAt: meta.receivedAt,
        direction: meta.direction, state: meta.state,
      });
    }
    return Response.json({ accepted: true } satisfies ImportResult);
  } catch {
    console.error(JSON.stringify({ stage, code: 'import_failed' }));
    return failure(503);
  }
}
