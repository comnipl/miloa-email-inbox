import { parseArgs } from 'node:util';
import { parseImportMailbox } from '@inbox/schema';
import { ImportError, preview, submit, worker } from './import';
import { labelMap, readMbox, scanCounts } from './mbox';
import { outlook } from './outlook';

function options() {
  const { positionals: paths, values } = parseArgs({
    allowPositionals: true,
    options: {
      mailbox: { type: 'string' }, state: { type: 'string', default: 'source' },
      label: { type: 'string', multiple: true }, sent: { type: 'boolean' },
      apply: { type: 'boolean' }, status: { type: 'boolean' }, outlook: { type: 'boolean' },
    },
  });
  const { apply, status, state, sent = false, outlook } = values;
  if (status && apply) throw new Error();
  if (status || outlook) {
    if (paths.length || sent || values.label) throw new Error();
  } else if (!paths.length) throw new Error();
  if (state !== 'source' && state !== 'archived' && state !== 'rules') throw new Error();
  return { paths, mailbox: parseImportMailbox(values.mailbox), apply, status, state, sent, outlook, map: labelMap(values.label) } as const;
}

let wrapped: number | undefined;
function report(line: string, final: boolean) {
  if (!process.stdout.isTTY) return console.log(line);
  const up = wrapped ? `\x1b[${wrapped}A` : '';
  process.stdout.write(up + '\r\x1b[J' + line + (final ? '\n' : ''));
  wrapped = final ? undefined : Math.floor((line.length - 1) / process.stdout.columns);
}

async function main() {
  let args: ReturnType<typeof options>;
  try {
    args = options();
  } catch {
    throw new ImportError('Usage: pnpm import-mail --mailbox ADDRESS [--state source|archived|rules] ' +
      '(--status [--outlook] | (--outlook | FILE... [--sent] [--label KEY=NAME]) [--apply])');
  }
  const { paths, mailbox, apply, status, state, sent, map } = args;
  const { WORKER_URL, ADMIN_TOKEN } = process.env;
  const client = WORKER_URL && ADMIN_TOKEN ? worker(WORKER_URL, ADMIN_TOKEN) : undefined;
  if (!client && (apply || status || WORKER_URL || ADMIN_TOKEN)) throw new ImportError('Set WORKER_URL and ADMIN_TOKEN.');
  if (status && client) {
    console.log(JSON.stringify({ registration: await client.status(mailbox) }));
    return;
  }

  const messages = args.outlook ? await outlook(mailbox) : undefined;
  let invalid = false;
  let unknown = false;
  async function* source(inspect: boolean) {
    if (messages) yield* messages;
    for (const [index, path] of paths.entries()) {
      const counts = scanCounts();
      try {
        yield* readMbox(path, counts, map, sent);
      } catch {
        throw new ImportError(`Cannot read mbox file ${index + 1}.`);
      }
      const unrecognized = counts.labeled && !counts.labels.size;
      if (inspect || counts.invalid || unrecognized) {
        console.log(JSON.stringify({ file: index + 1, ...counts, labels: [...counts.labels], unrecognized }));
      }
      invalid ||= counts.invalid > 0;
      unknown ||= unrecognized;
    }
  }

  const summary = await preview(source(true), mailbox, apply ? undefined : client);
  console.log(JSON.stringify({ preview: summary, state }));
  if (invalid) throw new ImportError('Invalid mbox. Check firstInvalidLine in each file.');
  if (unknown) {
    const warning = 'No system labels recognized. Add --label mappings before applying.';
    if (apply) throw new ImportError(warning);
    console.error(warning);
  }
  if (apply && client) {
    const result = await submit(source(false), mailbox, state, client, summary.total, report);
    if (result.failed || invalid || unknown) process.exitCode = 1;
  }
}

await main().catch(error => {
  if (wrapped !== undefined) process.stdout.write('\n');
  console.error(error instanceof ImportError ? error.message : 'Import failed. Check WORKER_URL and the Worker response.');
  process.exitCode = 1;
});
