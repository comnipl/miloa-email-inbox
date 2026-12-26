import {
  cleanMailText, encodeEmail, neutralizeDirectives, prepareEmailBody, resolveAccount, truncateUtf8,
  type Email, type EmailIds, type WorkerConfig,
} from '@inbox/schema';
import type { Identity, Mail } from './ledger';
import type { MailPart, ParsedMail } from './parseMail';
import { applyRules } from './rules';

const encoder = new TextEncoder();
const fieldBudget = 240 * 1024;
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
export const fieldText = (text: string) => truncateUtf8(cleanMailText(text), 4096);

function normalize(part: MailPart): MailPart {
  let { filename, contentType } = part;
  if (!filename.trim() || /[\r\n\0]/.test(filename)) filename = 'attachment';
  const chars = [...filename];
  if (chars.length > 255) {
    const dot = chars.lastIndexOf('.');
    const suffix = dot > 0 && chars.length - dot < 255 ? chars.slice(dot) : [];
    filename = chars.slice(0, 255 - suffix.length).concat(suffix).join('');
  }
  if ([...contentType].length > 255 || !/^[^\s/;]+\/[^\s/;]+(?:;[^\r\n]*)?$/.test(contentType) || contentType.includes('\0')) {
    contentType = 'application/octet-stream';
  }
  return { filename, contentType, bytes: part.bytes };
}

type Part = MailPart & { hash: string } & (
  { field: 'htmlBody' | 'attachments' } | { field: 'inlineAssets'; contentId: string }
);

async function hash(part: MailPart) {
  const stream = new crypto.DigestStream('SHA-256');
  const writer = stream.getWriter();
  await writer.write(encoder.encode(JSON.stringify([part.filename, part.contentType])));
  await writer.write(part.bytes);
  await writer.close();
  return btoa(String.fromCharCode(...new Uint8Array(await stream.digest)));
}

function attach(mail: Email, part: Part, id: string) {
  switch (part.field) {
    case 'attachments': (mail.attachments ??= []).push(id); break;
    case 'inlineAssets': (mail.inlineAssets ??= []).push({ file: id, contentId: part.contentId }); break;
    default: mail[part.field] = id;
  }
}

export async function draft(
  parsed: ParsedMail, raw: ArrayBuffer, row: Mail, identity: Identity, config: WorkerConfig, ids: EmailIds,
) {
  const warnings = new Set(parsed.warnings);
  const warn = (message: string) => warnings.add(message);
  const text = (value: string) => {
    const result = fieldText(value);
    if (result.length < value.length) warn('Long field truncated');
    return result;
  };
  const subject = cleanMailText(parsed.subject).trim();
  const title = truncateUtf8(subject, 4096) || '(No Subject)';
  if (title.length < subject.length) warn('Subject truncated');
  const body = prepareEmailBody(parsed.body);
  if (body.length < neutralizeDirectives(cleanMailText(parsed.body)).length) warn('Body truncated');
  const actions = applyRules(config.rules, parsed, identity.account);
  const email: Email = {
    direction: 'Inbound', account: text(identity.account), threadId: identity.thread_id,
    receivedAt: new Date(row.received_at).toISOString(), sentAt: parsed.sentAt,
    fromAddress: parsed.fromAddress && text(parsed.fromAddress), fromName: parsed.fromName && text(parsed.fromName),
    messageId: identity.message_id === null ? undefined : text(identity.message_id),
    inReplyTo: parsed.inReplyTo && text(parsed.inReplyTo), snippet: parsed.snippet,
    to: parsed.to?.map(text), cc: parsed.cc?.map(text), references: parsed.references?.map(text),
    read: actions.read, starred: actions.star,
  };
  const parts: Part[] = [];
  const hashes = new Map<string, number>();
  const needsRaw = () => warnings.size > 0 || config.rawEml === 'always';
  async function add(source: MailPart, field: Part['field'], contentId = '') {
    const part = normalize(source);
    if (source.filename !== part.filename || source.contentType !== part.contentType) warn('File metadata adjusted');
    const digest = await hash(part);
    hashes.set(digest, (hashes.get(digest) ?? 0) + 1);
    if (field === 'inlineAssets') parts.push({ ...part, field, contentId: text(contentId), hash: digest });
    else parts.push({ ...part, field, hash: digest });
  }
  if (parsed.html !== undefined) {
    await add({ filename: 'body.html', contentType: 'text/html; charset=utf-8', bytes: encoder.encode(parsed.html) }, 'htmlBody');
  }
  for (const asset of parsed.inlineAssets) {
    if (hashes.size > 256) break;
    await add(asset, 'inlineAssets', asset.contentId);
  }
  for (const part of parsed.attachments) {
    if (hashes.size > 256) break;
    await add(part, 'attachments');
  }
  if (hashes.size > 256) warn('File limit exceeded');

  // Use real-width IDs before uploading, including room for a fallback original.
  const preview: Email = { ...email, rawEml: ids.tagId };
  for (const part of parts) attach(preview, part, ids.tagId);
  const values = encodeEmail(preview, ids);
  let size = bytes(values);
  for (const field of ['references', 'cc', 'to'] as const) {
    const items = email[field];
    while (items?.length && size > fieldBudget) {
      size -= bytes({ type: 'text', value: items.pop() }) + (items.length ? 1 : 0);
      warn('Field limit exceeded');
    }
  }
  while (size > fieldBudget || hashes.size > (needsRaw() ? 255 : 256)) {
    const last = parts.pop();
    if (!last) break;
    const count = hashes.get(last.hash)!;
    if (count === 1) hashes.delete(last.hash);
    else hashes.set(last.hash, count - 1);
    const field = values[ids.fields[last.field]];
    if (field?.type === 'array') {
      const index = last.field === 'attachments' ? preview.attachments!.length : preview.inlineAssets!.length;
      size -= bytes(field.value[index - 1]) + (index > 1 ? 1 : 0);
      if (last.field === 'attachments') preview.attachments!.pop();
      else preview.inlineAssets!.pop();
    }
    warn('File or field limit exceeded');
  }
  const original = { filename: 'message.eml', contentType: 'message/rfc822', bytes: new Uint8Array(raw) };
  const tags = actions.tags.filter(tag => tag !== ids.tagId);
  const rawRequired = needsRaw();
  const includeOriginal = (files: ReadonlyMap<string, string | undefined>) =>
    rawRequired || [...files.values()].includes(undefined);
  if (!resolveAccount(config.accounts, row.rcpt_to)) warn('No account matched the recipient');
  return {
    archive: actions.archive, tags, parts, includeOriginal,
    async original() {
      return { ...original, hash: await hash(original) };
    },
    create(files: ReadonlyMap<string, string | undefined>, rawEml?: string, tagError?: string) {
      const fields = { ...email, rawEml };
      const messages = new Set(warnings);
      for (const part of parts) {
        const id = files.get(part.hash);
        if (id) attach(fields, part, id);
        else messages.add('File omitted by upload limits');
      }
      if (!rawEml && includeOriginal(files)) messages.add('Original omitted by upload limits');
      const report = [...tagError ? [`Tags omitted (${tagError}): ${tags.join(', ')}`] : [], ...messages].join('\n');
      if (report) {
        const value = fieldText(report);
        // Escaped control characters can use six JSON bytes per input byte.
        fields.importWarnings = bytes(value) > 15 * 1024 ? truncateUtf8(value, 2048) : value;
      }
      return {
        title, body, tag_ids: tagError ? [ids.tagId] : [ids.tagId, ...tags],
        field_values: encodeEmail(fields, ids),
      };
    },
  };
}
