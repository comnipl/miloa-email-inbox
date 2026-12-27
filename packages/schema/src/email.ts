import type { FieldValue, FieldValues } from '@comnipl/miloa-plugin-contract';
import * as v from 'valibot';
import { emailTag, type EmailField, type EmailIds } from './tag';
import { miloaId } from './id';
import { cleanMailText, SNIPPET_BYTES, truncateUtf8 } from './text';

const timestamp = v.pipe(
  v.string(),
  v.check(value => {
    if (!/^\d{4}-/.test(value) || value.startsWith('0000')) return false;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value;
  }, 'Expected a UTC timestamp with milliseconds'),
);
const mailText = v.pipe(v.string(), v.transform(cleanMailText));
const text = v.optional(mailText);
const texts = v.optional(v.array(mailText));

const email = v.object({
  direction: v.optional(v.picklist(['Inbound', 'Outbound'])),
  subject: text,
  fromAddress: text,
  fromName: text,
  to: texts,
  cc: texts,
  account: text,
  receivedAt: timestamp,
  sentAt: v.optional(timestamp),
  read: v.boolean(),
  starred: v.boolean(),
  snippet: text,
  messageId: text,
  importWarnings: text,
  inReplyTo: text,
  references: texts,
  threadId: text,
  textBody: v.optional(miloaId),
  htmlBody: v.optional(miloaId),
  attachments: v.optional(v.array(miloaId)),
  inlineAssets: v.optional(v.array(v.object({ contentId: mailText, file: miloaId }))),
  rawEml: v.optional(miloaId),
} satisfies Record<EmailField, v.GenericSchema>);

export type Email = v.InferOutput<typeof email>;

const keys = Object.keys(emailTag.fields) as EmailField[];

export function encodeEmail(input: Email, ids: EmailIds): FieldValues {
  const mail = v.parse(email, input);
  const result: Record<string, FieldValue> = {};
  for (const key of keys) {
    const id = ids.fields[key];
    if (mail[key] === undefined) continue;
    switch (key) {
      case 'direction':
        result[id] = { type: 'enum', value: { variant_id: ids.direction[mail[key]], field_values: {} } };
        break;
      case 'inlineAssets':
        result[id] = { type: 'array', value: mail[key].map(asset => ({
          type: 'object', value: { field_values: {
            [ids.inlineAssets.contentId]: { type: 'text', value: asset.contentId },
            [ids.inlineAssets.file]: { type: 'file', value: asset.file },
          } },
        })) };
        break;
      case 'to':
      case 'cc':
      case 'references':
      case 'attachments':
        result[id] = { type: 'array', value: mail[key].map(value => ({
          type: key === 'attachments' ? 'file' : 'text', value,
        })) };
        break;
      case 'textBody':
      case 'htmlBody':
      case 'rawEml':
        result[id] = { type: 'file', value: mail[key] };
        break;
      case 'receivedAt':
      case 'sentAt':
        result[id] = { type: 'date_time', value: mail[key] };
        break;
      case 'read':
      case 'starred':
        result[id] = { type: 'boolean', value: mail[key] };
        break;
      case 'snippet':
        result[id] = { type: 'text', value: truncateUtf8(mail[key], SNIPPET_BYTES) };
        break;
      default:
        result[id] = { type: 'text', value: mail[key] };
    }
  }
  return result;
}

export function decodeEmail(values: FieldValues, ids: EmailIds): Email {
  const mail: Partial<Record<EmailField, unknown>> = {};
  for (const key of keys) {
    const field = values[ids.fields[key]];
    if (!field) continue;
    const spec = emailTag.fields[key];
    if (field.type !== spec.kind) throw new Error(`Invalid field type: ${spec.name}`);
    if (field.type === 'enum') {
      const direction = Object.entries(ids.direction).find(([, id]) => id === field.value.variant_id);
      if (!direction) throw new Error('Unknown Direction');
      mail[key] = direction[0];
    } else if (field.type === 'array' && 'element' in spec) {
      mail[key] = field.value.map(item => {
        if (item.type !== spec.element) throw new Error(`Invalid item type: ${spec.name}`);
        if (item.type !== 'object') return item.value;
        const nested = item.value.field_values;
        const contentId = nested[ids.inlineAssets.contentId];
        const file = nested[ids.inlineAssets.file];
        if (contentId?.type !== 'text' || file?.type !== 'file') throw new Error('Invalid inline asset');
        return { contentId: contentId.value, file: file.value };
      });
    } else {
      mail[key] = field.value;
    }
  }
  return v.parse(email, mail);
}
