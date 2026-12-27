export const BODY_BYTES = 64 * 1024;
export const SNIPPET_BYTES = 1024;

export function normalizeMessageId(input: string): string | undefined {
  const trimmed = input.trim();
  const id = trimmed.startsWith('<') && trimmed.endsWith('>')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
  return id && !/[<>\s]/u.test(id) ? id : undefined;
}

export function truncateUtf8(text: string, limit: number): string {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid byte limit');
  if (text.length * 3 <= limit) return text;
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(limit));
  return text.slice(0, read);
}

export function cleanMailText(text: string): string {
  return text.replaceAll('\0', '\uFFFD');
}

export function excerpt(text: string): string {
  let snippet = '';
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('>')) continue;
    if (/^(?:On .+ wrote:|.+(?:さん|様)は書きました[:：])$/i.test(trimmed)) continue;
    if (/^(?:--|-{2,}\s*Original Message\s*-{2,})$/i.test(trimmed)) break;
    if (snippet) snippet += ' ';
    snippet += trimmed.slice(0, SNIPPET_BYTES);
    if (snippet.length >= SNIPPET_BYTES) break;
  }
  return truncateUtf8(cleanMailText(snippet), SNIPPET_BYTES);
}
