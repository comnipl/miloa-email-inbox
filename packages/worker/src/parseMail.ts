import { cleanMailText, normalizeMessageId, type Email } from '@inbox/schema';
import PostalMime, { type Address, type Attachment, type Email as MimeMessage } from 'postal-mime';
import { limitParts } from './largeMail';
import { mailText } from './mailText';

export interface MailPart {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface ParsedMail extends Pick<Email,
  'fromAddress' | 'fromName' | 'to' | 'cc' | 'sentAt' | 'inReplyTo' | 'references'
> {
  headers: MimeMessage['headers'];
  messageId: string;
  subject: string;
  body: string;
  snippet: string;
  html?: string;
  attachments: MailPart[];
  inlineAssets: (MailPart & { contentId: string })[];
  warnings: string[];
  /** Include the original in Raw EML. Its file slot is already reserved. */
  needsRawEml: boolean;
}

const MAX_MIME_MIB = 8;
const FILE_LIMIT = 256;
const FILE_NAME_CHARS = 255;
const encoder = new TextEncoder();

function splitMessage(raw: ArrayBuffer) {
  const bytes = new Uint8Array(raw);
  let start = 0;
  while (start < bytes.length) {
    const lf = bytes.indexOf(10, start);
    if (lf < 0) break;
    if (lf === start || (lf === start + 1 && bytes[start] === 13)) {
      return { headers: bytes.subarray(0, start), body: bytes.subarray(lf + 1) };
    }
    start = lf + 1;
  }
  return { headers: bytes, body: bytes.subarray(bytes.length) };
}

async function fallbackId(raw: ArrayBuffer, mail: MimeMessage): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', splitMessage(raw).body);
  const key = JSON.stringify([mail.date, mail.from, mail.subject, Array.from(new Uint8Array(hash))]);
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(key));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex}@generated.invalid`;
}

function addresses(list: Address[] = []): string[] {
  return list.flatMap(address => address.group ?? [address])
    .map(mailbox => cleanMailText(mailbox.address)).filter(Boolean);
}

function mailId(value = '') {
  return normalizeMessageId(cleanMailText(value));
}

function ids(value = ''): string[] {
  const candidates = value.match(/<[^<>]+>/g) ?? value.split(/\s+/);
  return candidates.map(mailId).filter(id => id !== undefined);
}

function asPart(attachment: Attachment): MailPart {
  const { mimeType, filename } = attachment;
  const name = cleanMailText(filename?.trim() || (mimeType === 'message/rfc822' ? 'message.eml' : 'attachment'));
  const chars = Array.from(name);
  if (chars.length > FILE_NAME_CHARS) {
    const dot = chars.lastIndexOf('.');
    const suffix = dot > 0 && chars.length - dot < FILE_NAME_CHARS ? chars.length - dot : 0;
    chars.splice(FILE_NAME_CHARS - suffix, chars.length - FILE_NAME_CHARS);
  }
  return {
    filename: chars.join(''),
    contentType: mimeType.length <= 255 && /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mimeType)
      ? mimeType : 'application/octet-stream',
    get bytes() {
      const { content } = attachment;
      if (typeof content === 'string') return encoder.encode(content);
      return content instanceof Uint8Array ? content : new Uint8Array(content);
    },
  };
}

function files(mail: MimeMessage, cids: Set<string>, body: string, includeRawEml: boolean) {
  const attachments: MailPart[] = [];
  const inlineAssets: ParsedMail['inlineAssets'] = [];
  for (const attachment of mail.attachments) {
    const part = asPart(attachment);
    const contentId = mailId(attachment.contentId);
    if (part.contentType.startsWith('image/') && contentId && cids.has(contentId)) {
      inlineAssets.push(Object.assign(part, { contentId }));
    } else {
      attachments.push(part);
    }
  }

  const count = attachments.length + inlineAssets.length;
  const slots = FILE_LIMIT - Number(Boolean(mail.html)) - Number(Boolean(body));
  const needsRawEml = includeRawEml || count > slots;
  const available = slots - Number(needsRawEml);
  attachments.splice(available);
  inlineAssets.splice(available - attachments.length);
  return { attachments, inlineAssets, needsRawEml, omitted: count - attachments.length - inlineAssets.length };
}

async function headersOnly(raw: ArrayBuffer): Promise<MimeMessage> {
  const { headers } = splitMessage(raw);
  // postal-mime charges at least 64 bytes per header line against its 2 MiB limit.
  let remaining = 2 * 1024 * 1024;
  let end = 0;
  while (end < headers.length) {
    const lf = headers.indexOf(10, end);
    let lineEnd = lf < 0 ? headers.length : lf;
    while (lineEnd > end && headers[lineEnd - 1] === 13) lineEnd--;
    remaining -= Math.max(64, lineEnd - end);
    if (remaining < 0) break;
    end = lf < 0 ? headers.length : lf + 1;
  }
  try {
    const mail = await PostalMime.parse(headers.subarray(0, end), { forceRfc822Attachments: true });
    return { ...mail, text: undefined, html: undefined, attachments: [] };
  } catch {
    return { headers: [], headerLines: [], attachments: [] };
  }
}

type ParseOptions = { includeRawEml?: boolean; headersOnly?: boolean; mode?: 'normal' | 'reimport' | 'bodyOnly' };

async function readMime(raw: ArrayBuffer, { headersOnly: skipContent, mode }: ParseOptions) {
  const large = raw.byteLength > MAX_MIME_MIB * 1024 * 1024;
  if (skipContent || (mode === 'bodyOnly' && !large)) {
    return { mail: await headersOnly(raw), warning: 'Only headers were imported.' };
  }
  const parser = new PostalMime({ forceRfc822Attachments: true });
  const truncated = large ? limitParts(parser) : undefined;
  const mail = await parser.parse(raw).catch(() => undefined);
  if (mail?.headers.length && !parser.invalidMultipart) {
    if (mode === 'bodyOnly') return {
      mail: { ...mail, attachments: [] }, omitHtml: true,
      warning: 'Only body text was imported after repeated interruptions. See the original.',
    };
    if (truncated?.size) return {
      mail, omitHtml: truncated.has('text/html'),
      warning: `Only part of the message body was read (${[...truncated].join(', ')}). See the original.`,
    };
    return { mail };
  }
  if (mode === 'reimport') throw new Error('Could not parse MIME content');
  return { mail: await headersOnly(raw), warning: 'Could not parse MIME content. Only headers were imported.' };
}

export async function parseMail(raw: ArrayBuffer, options: ParseOptions = {}): Promise<ParsedMail> {
  const { mail, warning, omitHtml } = await readMime(raw, options);
  const warnings = warning ? [warning] : [];
  const { body, snippet, cids } = mailText(mail.text, mail.html);
  if (omitHtml) {
    mail.html = undefined;
    cids.clear();
  }
  const { attachments, inlineAssets, needsRawEml, omitted } = files(mail, cids, body, !!options.includeRawEml || Boolean(warning));
  if (omitted) warnings.push(`File limit of ${FILE_LIMIT} reached. Omitted ${omitted}.`);

  const date = new Date(mail.date ?? '');
  const sentAt = date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999 ? date.toISOString() : undefined;
  if (mail.date !== undefined && !sentAt) warnings.push('Invalid Date header.');
  const from = mail.from?.group?.[0] ?? mail.from;
  return {
    headers: mail.headers,
    subject: cleanMailText(mail.subject?.trim() || '(No Subject)'),
    fromAddress: from?.address ? cleanMailText(from.address) : undefined,
    fromName: from?.name ? cleanMailText(from.name) : undefined,
    to: addresses(mail.to),
    cc: addresses(mail.cc),
    sentAt,
    messageId: mailId(mail.messageId) ?? await fallbackId(raw, mail),
    inReplyTo: ids(mail.inReplyTo)[0],
    references: ids(mail.references),
    body, snippet, html: mail.html, attachments, inlineAssets, needsRawEml, warnings,
  };
}
