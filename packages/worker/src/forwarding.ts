import { resolveAccount, type WorkerConfig } from '@inbox/schema';
import type { Header } from 'postal-mime';

export function receivesForwards(config: WorkerConfig, recipient: string) {
  return config.forwardingRecipients?.includes(recipient.trim().toLowerCase()) ?? false;
}

function mailbox(value: string) {
  const address = value.startsWith('<') && value.endsWith('>') ? value.slice(1, -1) : value;
  return /^[^@*<>,;\s]+@[^@*<>,;\s]+$/.test(address) ? address.toLowerCase() : undefined;
}

// Gmail renames an earlier hop's X-Forwarded-For to X-X-Forwarded-For when it forwards the message again.
const forwardedFor = /^(?:x-)+forwarded-for$/;

function originalRecipient(headers: Header[], recipient: string) {
  const envelope = recipient.trim().toLowerCase();
  let original: string | undefined;
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i]!;
    if (forwardedFor.test(header.key)) break;
    if (header.key !== 'x-forwarded-to') continue;
    const destination = original ?? envelope;
    if (mailbox(header.value.trim()) !== destination) break;
    const record = headers[++i];
    if (!record || !forwardedFor.test(record.key)) break;
    const parts = record.value.trim().split(/[ \t]+/, 3);
    if (parts.length !== 2 || mailbox(parts[1]!) !== destination) break;
    const source = mailbox(parts[0]!);
    if (!source) break;
    original = source;
  }
  return original;
}

export function deliveryAccount(config: WorkerConfig, recipient: string, headers: Header[]) {
  if (receivesForwards(config, recipient)) {
    const original = originalRecipient(headers, recipient);
    const match = original && resolveAccount(config.accounts, original);
    if (match) return match;
  }
  return resolveAccount(config.accounts, recipient);
}
