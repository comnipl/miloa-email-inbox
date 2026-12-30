import {
  cleanMailText, encodeEmail, truncateUtf8, type Email, type EmailIds, type ImportMetadata, type WorkerConfig,
} from '@inbox/schema';
import { deliveryAccount } from './forwarding';
import type { Identity, Mail } from './ledger';
import type { MailPart, ParsedMail } from './parseMail';
import { applyRules } from './rules';

const encoder = new TextEncoder();
const TEXT_BYTES = 4096;
/** miloa accepts 256 KiB. The rest is for Import Warnings, which are written after this check. */
const FIELD_BUDGET = 225 * 1024;
const FILE_LIMIT = 256;

const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
export const fieldText = (text: string) => truncateUtf8(cleanMailText(text), TEXT_BYTES);

export async function hashed({ filename, contentType, bytes }: MailPart) {
  const stream = new crypto.DigestStream('SHA-256');
  const writer = stream.getWriter();
  await writer.write(encoder.encode(JSON.stringify([filename, contentType])));
  await writer.write(bytes);
  await writer.close();
  return { filename, contentType, bytes, hash: btoa(String.fromCharCode(...new Uint8Array(await stream.digest))) };
}

export function draft(
  parsed: ParsedMail, raw: ArrayBuffer, row: Mail, identity: Identity, config: WorkerConfig, ids: EmailIds,
) {
  const warnings = new Set(parsed.warnings);
  if (identity.account === row.rcpt_to.toLowerCase() && !deliveryAccount(config, row.rcpt_to, parsed.headers, row.import_direction)) {
    warnings.add('No account matched the recipient.');
  }
  let incomplete = parsed.needsRawEml;
  const omit = (warning: string) => {
    incomplete = true;
    warnings.add(warning);
  };
  const text = (value: string) => {
    const result = fieldText(value);
    if (result.length < value.length) omit('Long values were truncated.');
    return result;
  };

  const actions = applyRules(config.rules, parsed, identity.account);
  const state: Exclude<ImportMetadata['state'], 'rules'> = row.import_state ? JSON.parse(row.import_state)
    : row.import_direction === 'Outbound' ? { read: true, archived: true, starred: false }
    : { read: actions.read, archived: actions.archive, starred: actions.star };
  const tags = actions.tags.filter(tag => tag !== ids.tagId);
  const subject = text(parsed.subject);
  const email: Email = {
    direction: row.import_direction ?? 'Inbound', subject, account: text(identity.account), threadId: identity.thread_id,
    receivedAt: new Date(row.received_at).toISOString(), sentAt: parsed.sentAt,
    fromAddress: text(parsed.fromAddress ?? row.mail_from) || undefined, fromName: parsed.fromName && text(parsed.fromName),
    messageId: text(identity.message_id), inReplyTo: parsed.inReplyTo && text(parsed.inReplyTo),
    snippet: parsed.snippet, read: state.read, starred: state.starred,
  };
  const plain = parsed.body
    ? { filename: 'body.txt', contentType: 'text/plain; charset=utf-8', bytes: encoder.encode(parsed.body) }
    : undefined;
  const html = parsed.html
    ? { filename: 'body.html', contentType: 'text/html; charset=utf-8', bytes: encoder.encode(parsed.html) }
    : undefined;
  const lists = {
    references: (parsed.references ?? []).map(text),
    cc: (parsed.cc ?? []).map(text),
    to: (parsed.to ?? []).map(text),
    inlineAssets: parsed.inlineAssets.map(part => ({ part, contentId: text(part.contentId) })),
    attachments: parsed.attachments.slice(),
  };

  function fields(id: (part: MailPart) => string | undefined, rawEml: string | undefined): Email {
    return {
      ...email, references: lists.references, cc: lists.cc, to: lists.to, rawEml,
      textBody: plain && id(plain), htmlBody: html && id(html),
      attachments: lists.attachments.flatMap(part => id(part) ?? []),
      inlineAssets: lists.inlineAssets.flatMap(({ part, contentId }) => {
        const file = id(part);
        return file ? { contentId, file } : [];
      }),
    };
  }

  // Every ID has the same length, so the final size is known before anything is uploaded.
  const values = encodeEmail(fields(() => ids.tagId, ids.tagId), ids);
  let size = jsonBytes(values);
  for (const field of ['references', 'cc', 'to', 'inlineAssets', 'attachments'] as const) {
    const value = values[ids.fields[field]];
    if (value?.type !== 'array') continue;
    let length = value.value.length;
    while (size > FIELD_BUDGET && length > 0) size -= jsonBytes(value.value[--length]) + 1;
    if (length < value.value.length) {
      lists[field].splice(length);
      omit('Values were omitted to fit the entry size limit.');
    }
  }
  const files = () => [
    ...html ? [html] : [], ...lists.attachments, ...lists.inlineAssets.map(asset => asset.part), ...plain ? [plain] : [],
  ];
  if (incomplete && !parsed.needsRawEml && files().length === FILE_LIMIT) {
    (lists.inlineAssets.length ? lists.inlineAssets : lists.attachments).pop();
    omit('A file was omitted to make room for the original.');
  }

  return {
    archive: state.archived, tags, files: files(), incomplete,
    original: { filename: 'message.eml', contentType: 'message/rfc822', bytes: new Uint8Array(raw) },
    create(uploaded: ReadonlyMap<MailPart, string>, rawEml?: string, tagError?: string) {
      const report = [...tagError ? [`Tags omitted (${tagError}): ${tags.join(', ')}`] : [], ...warnings];
      const omitted = files().some(part => !uploaded.has(part));
      if (omitted) report.push('Files were omitted by the upload size limit.');
      if ((incomplete || omitted) && !rawEml) report.push('The original was omitted by the upload size limit.');
      return {
        title: subject, body: '', tag_ids: tagError ? [ids.tagId] : [ids.tagId, ...tags],
        field_values: encodeEmail({
          ...fields(part => uploaded.get(part), rawEml),
          importWarnings: report.length ? fieldText(report.join('\n')) : undefined,
        }, ids),
      };
    },
  };
}
