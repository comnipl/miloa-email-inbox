import { resolveAccount, type ImportMetadata, type WorkerConfig } from '@inbox/schema';
import type { Header } from 'postal-mime';

export function receivesForwards(config: WorkerConfig, recipient: string) {
  return config.forwardingRecipients?.includes(recipient.trim().toLowerCase()) ?? false;
}

function mailbox(value: string) {
  const address = value.startsWith('<') && value.endsWith('>') ? value.slice(1, -1) : value;
  return /^[^@*<>,;\s]+@[^@*<>,;\s]+$/.test(address) ? address.toLowerCase() : undefined;
}

function resentFrom(value: string) {
  const trimmed = value.trim();
  const named = /^(?:"(?:[^"\\]|\\.)*"\s*|[^"@<>,;:()\\[\]]+)?<([^<>]+)>$/.exec(trimmed);
  const address = mailbox(named?.[1]?.trim() ?? trimmed);
  if (!address) return undefined;
  const [local, domain] = address.split('@');
  if (!local || !domain || /["():\\[\]]/.test(address)) return undefined;
  if (local.split('.').includes('')) return undefined;
  for (const label of domain.split('.')) {
    if (!/^[\p{L}\p{Nd}][\p{L}\p{M}\p{Nd}-]*$/u.test(label) || label.endsWith('-')) return undefined;
  }
  return address;
}

// Gmail renames an earlier hop's X-Forwarded-For to X-X-Forwarded-For when it forwards the message again.
const forwardedFor = /^(?:x-)+forwarded-for$/;

function forwardingSources(headers: Header[], recipient: string) {
  const sources: string[] = [];
  let innerStart = 0;
  let destination = recipient.trim().toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i]!;
    if (forwardedFor.test(header.key)) return sources;
    if (header.key !== 'x-forwarded-to') continue;
    if (mailbox(header.value.trim()) !== destination) return sources;
    const record = headers[++i];
    if (!record || !forwardedFor.test(record.key)) return sources;
    const parts = record.value.trim().split(/[ \t]+/, 3);
    if (parts.length !== 2 || mailbox(parts[1]!) !== destination) return sources;
    const source = mailbox(parts[0]!);
    if (!source) return sources;
    sources.push(source);
    destination = source;
    innerStart = i + 1;
  }
  for (let i = innerStart; i < headers.length; i++) {
    const header = headers[i]!;
    if (header.key !== 'resent-from') continue;
    const source = resentFrom(header.value);
    if (source) sources.push(source);
  }
  return sources;
}

export function deliveryAccount(
  config: WorkerConfig, recipient: string, headers: Header[], direction: ImportMetadata['direction'] | null,
) {
  if (direction === 'Inbound' || (direction === null && receivesForwards(config, recipient))) {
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
