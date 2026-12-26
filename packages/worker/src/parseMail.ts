import type { Email } from '@inbox/schema';

export interface MailPart {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface ParsedMail extends Pick<Email,
  'fromAddress' | 'fromName' | 'to' | 'cc' | 'sentAt' | 'messageId' | 'inReplyTo' | 'references'
> {
  subject: string;
  body: string;
  snippet: string;
  html?: string;
  attachments: MailPart[];
  inlineAssets: (MailPart & { contentId: string })[];
  warnings: string[];
}

export const parseMail: (raw: ArrayBuffer) => Promise<ParsedMail> = async () => {
  throw new Error('parseMail is not implemented');
};
