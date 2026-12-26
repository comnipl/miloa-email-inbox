export interface InlineImage {
  contentId: string;
  contentType: string;
  bytes: ArrayBuffer;
}

export interface EmailContent {
  html: string;
  images?: readonly InlineImage[];
}

export type EmailLink = { url: string } | { scheme: string };
export type EmailStatus = 'loading' | 'ready' | 'error';

export const maxHeight = 32_768;
export const imageLimits = { count: 32, perImage: 5 * 1024 ** 2, total: 16 * 1024 ** 2 };

export function selectImages(images: readonly InlineImage[] = []) {
  const selected: InlineImage[] = [];
  let total = 0;
  for (const { contentId, contentType, bytes } of images) {
    if (selected.length === imageLimits.count) break;
    if (bytes.byteLength > imageLimits.perImage || total + bytes.byteLength > imageLimits.total) continue;
    if (!/^image\/(png|jpeg|gif|webp|avif|bmp)$/i.test(contentType)) continue;
    selected.push({ contentId, contentType, bytes });
    total += bytes.byteLength;
  }
  return selected;
}

export function classifyLink(value: string): EmailLink | null {
  const url = URL.parse(value);
  if (!url) return null;
  const scheme = url.protocol.slice(0, -1);
  switch (scheme) {
    case 'https':
    case 'http':
    case 'mailto':
    case 'tel':
      return { url: url.href };
    case 'javascript':
    case 'vbscript':
    case 'data':
    case 'file':
    case 'blob':
      return null;
    default:
      return { scheme };
  }
}

export function readLink(data: Record<string, unknown>): EmailLink | null {
  if (typeof data.url === 'string' && !('scheme' in data)) {
    const link = classifyLink(data.url);
    return link && 'url' in link ? link : null;
  }
  if (typeof data.scheme === 'string' && !('url' in data) && /^[a-z][a-z0-9+.-]*$/.test(data.scheme)) {
    const link = classifyLink(data.scheme + ':');
    return link && 'scheme' in link ? link : null;
  }
  return null;
}
