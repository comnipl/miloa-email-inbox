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

function forwardingSources(headers: Header[], recipient: string) {
  const sources: string[] = [];
  let destination = recipient.trim().toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i]!;
    if (forwardedFor.test(header.key)) break;
    if (header.key !== 'x-forwarded-to') continue;
    if (mailbox(header.value.trim()) !== destination) break;
    const record = headers[++i];
    if (!record || !forwardedFor.test(record.key)) break;
    const parts = record.value.trim().split(/[ \t]+/, 3);
    if (parts.length !== 2 || mailbox(parts[1]!) !== destination) break;
    const source = mailbox(parts[0]!);
    if (!source) break;
    sources.push(source);
    destination = source;
  }
  return sources;
}

export function deliveryAccount(config: WorkerConfig, recipient: string, headers: Header[]) {
  if (receivesForwards(config, recipient)) {
    // Someone else's forwarder can precede the user's own address, and a bare * would claim it.
    const accounts = config.accounts.map(account => ({
      ...account, recipients: account.recipients.filter(pattern => pattern !== '*'),
    }));
    for (const source of forwardingSources(headers, recipient).reverse()) {
      const match = resolveAccount(accounts, source);
      if (match) return match;
    }
  }
  return resolveAccount(config.accounts, recipient);
}
