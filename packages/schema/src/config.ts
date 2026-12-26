import * as v from 'valibot';
import { miloaId } from './id';

const name = v.pipe(v.string(), v.trim(), v.nonEmpty());
const address = v.pipe(name, v.regex(/^[^@*\s]+@[^@*\s]+$/));
const recipient = v.pipe(name, v.regex(/^(?:\*|(?:\*|[^@*\s]+)@[^@*\s]+)$/), v.toLowerCase());
const account = v.strictObject({
  name,
  address,
  recipients: v.pipe(v.array(recipient), v.nonEmpty()),
});

const field = v.picklist(['fromAddress', 'fromName', 'to', 'cc', 'account', 'subject', 'messageId']);
const condition = v.variant('op', [
  v.strictObject({ field, op: v.picklist(['equals', 'contains']), value: name }),
  v.strictObject({
    field: v.picklist(['fromAddress', 'to', 'cc']),
    op: v.literal('domain'),
    value: v.pipe(name, v.regex(/^[^@*\s]+$/)),
  }),
  v.strictObject({ field, op: v.literal('exists') }),
]);
const action = v.variant('type', [
  v.strictObject({ type: v.literal('addTag'), tagId: miloaId }),
  v.strictObject({ type: v.picklist(['archive', 'read', 'star']) }),
]);
const rule = v.strictObject({
  all: v.pipe(v.array(condition), v.nonEmpty()),
  actions: v.pipe(v.array(action), v.nonEmpty()),
});
const workerConfig = v.strictObject({
  forwardingRecipients: v.optional(v.array(v.pipe(address, v.toLowerCase()))),
  accounts: v.pipe(
    v.array(account),
    v.nonEmpty(),
    v.check(accounts => {
      const recipients = accounts.flatMap(item => item.recipients);
      return new Set(recipients).size === recipients.length;
    }, 'Duplicate recipient'),
  ),
  rules: v.array(rule),
  rawEml: v.optional(v.picklist(['fallback', 'always']), 'fallback'),
  rawRetentionDays: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
});

export type WorkerConfig = v.InferOutput<typeof workerConfig>;
export type Account = v.InferOutput<typeof account>;
export type Rule = v.InferOutput<typeof rule>;

export function parseWorkerConfig(input: unknown): WorkerConfig {
  return v.parse(workerConfig, input);
}

export function resolveAccount(accounts: readonly Account[], rcptTo: string): Account | undefined {
  const normalized = rcptTo.trim().toLowerCase();
  if (!v.is(address, normalized)) return undefined;
  const at = normalized.indexOf('@');
  const domain = normalized.slice(at);
  const base = normalized.slice(0, at).split('+', 1)[0] + domain;
  for (const candidate of [normalized, base, '*' + domain, '*']) {
    const match = accounts.find(account => account.recipients.includes(candidate));
    if (match) return match;
  }
  return undefined;
}
