import * as v from 'valibot';

export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
export const MAX_IMPORT_METADATA_BYTES = 4096;
export const MAX_IMPORT_KEYS = 100;
export const IMPORT_METADATA_LENGTH = 'Import-Metadata-Length';

const key = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const mailbox = v.pipe(v.string(), v.maxLength(254), v.email(), v.toLowerCase());
const flags = v.strictObject({ read: v.boolean(), starred: v.boolean(), archived: v.boolean() });
const receivedAt = v.pipe(
  v.number(), v.integer(), v.minValue(Date.parse('0001-01-01T00:00:00Z')), v.maxValue(Date.parse('9999-12-31T23:59:59.999Z')),
);
const metadata = v.pipe(
  v.strictObject({
    key, mailbox, receivedAt,
    direction: v.picklist(['Inbound', 'Outbound']),
    state: v.union([v.literal('rules'), flags]),
  }),
  v.check(({ direction, state }) => direction === 'Inbound' || state === 'rules' || (state.read && state.archived)),
);
const check = v.strictObject({ keys: v.pipe(v.array(key), v.minLength(1), v.maxLength(MAX_IMPORT_KEYS)) });
const checked = v.strictObject({ existing: v.pipe(v.array(key), v.maxLength(MAX_IMPORT_KEYS)) });
const accepted = v.strictObject({ accepted: v.literal(true) });
const count = v.pipe(v.number(), v.integer(), v.minValue(0));
const progress = v.object({
  importUntil: v.nullable(count),
  imports: v.array(v.strictObject({ mailbox, queued: count, done: count, duplicate: count, failed: count })),
});

export type ImportMetadata = v.InferOutput<typeof metadata>;
export type ImportCheck = v.InferOutput<typeof check>;
export type ImportCheckResult = v.InferOutput<typeof checked>;
export type ImportResult = v.InferOutput<typeof accepted>;
export type ImportProgress = v.InferOutput<typeof progress>;

export const isImportReceivedAt = (input: unknown) => v.is(receivedAt, input);
export const parseImportMailbox = (input: unknown) => v.parse(mailbox, input);
export const parseImportMetadata = (input: unknown) => v.parse(metadata, input);
export const parseImportCheck = (input: unknown) => v.parse(check, input);
export const parseImportCheckResult = (input: unknown) => v.parse(checked, input);
export const parseImportResult = (input: unknown) => v.parse(accepted, input);
export const parseImportProgress = (input: unknown) => v.parse(progress, input);
