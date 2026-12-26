import type PostalMime from 'postal-mime';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const sextet = new Int16Array(256).fill(-1);
for (let i = 0; i < alphabet.length; i++) sextet[alphabet.charCodeAt(i)] = i;

function base64(source: Uint8Array) {
  const bytes = new Uint8Array(Math.floor(source.length * 3 / 4));
  let length = 0;
  let bits = 0;
  let buffer = 0;
  for (const byte of source) {
    // Some senders pad each line separately.
    if (byte === 61) bits = 0;
    const value = sextet[byte]!;
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[length++] = buffer >> bits;
    }
  }
  return bytes.subarray(0, length);
}

function hex(byte: number) {
  if (byte >= 48 && byte <= 57) return byte - 48;
  const lower = byte | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

function quotedPrintable(source: Uint8Array) {
  const bytes = new Uint8Array(source.length);
  let length = 0;
  let start = 0;
  while (start < source.length) {
    const lf = source.indexOf(10, start);
    const end = lf < 0 ? source.length : lf;
    const cr = end > start && source[end - 1] === 13;
    let stop = end - Number(cr);
    while (stop > start && (source[stop - 1] === 32 || source[stop - 1] === 9)) stop--;
    const soft = stop > start && source[stop - 1] === 61;
    if (soft) stop--;
    for (let i = start; i < stop; i++) {
      if (source[i] === 61 && i + 2 < stop) {
        const high = hex(source[i + 1]!);
        const low = hex(source[i + 2]!);
        if (high >= 0 && low >= 0) {
          bytes[length++] = (high << 4) | low;
          i += 2;
          continue;
        }
      }
      bytes[length++] = source[i]!;
    }
    if (!soft && lf >= 0) {
      if (cr) bytes[length++] = 13;
      bytes[length++] = 10;
    }
    start = end + 1;
  }
  return bytes.subarray(0, length);
}

function attachment(encoding: string) {
  let buffer: ArrayBufferLike;
  let start: number | undefined;
  let end = 0;
  let lastBreak = 0;
  return {
    update(line: Uint8Array, lineBreak: Uint8Array) {
      buffer = line.buffer;
      start ??= line.byteOffset;
      // postal-mime groups trailing CR bytes with the newline and synthesizes LF at EOF.
      end = lineBreak.buffer === buffer ? lineBreak.byteOffset + lineBreak.length : buffer.byteLength;
      lastBreak = lineBreak.buffer === buffer ? Math.min(2, lineBreak.length) : 0;
    },
    finalize(boundaryEnded: boolean) {
      // The line break before a MIME boundary belongs to the boundary (RFC 2046 §5.1.1).
      const source = start === undefined ? new Uint8Array() :
        new Uint8Array(buffer, start, end - start - (boundaryEnded ? lastBreak : 0));
      return () => encoding === 'base64' ? base64(source)
        : encoding === 'quoted-printable' ? quotedPrintable(source) : source;
    },
  };
}

export function limitParts(parser: PostalMime) {
  const remaining = { 'text/plain': 512 * 1024, 'text/html': 2 * 1024 * 1024 };
  const truncated = new Set<keyof typeof remaining>();
  parser.partDecoder = (kind, encoding, decoder) => {
    if (kind === 'multipart') return { update() {}, finalize: () => null };
    if (kind === 'attachment') return attachment(encoding);
    return {
      update(line, lineBreak) {
        const available = remaining[kind];
        if (line.length + lineBreak.length > available) truncated.add(kind);
        if (!available) return;
        remaining[kind] = Math.max(0, available - line.length - lineBreak.length);
        decoder.update(line.subarray(0, available), lineBreak);
      },
      finalize: ended => decoder.finalize(ended),
    };
  };
  return truncated;
}
