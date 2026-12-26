export interface InlineImage {
  contentId: string;
  contentType: string;
  bytes: ArrayBuffer;
}

export interface EmailContent {
  html: string;
  /** Reuse the array while displaying the same message. A new array starts a new render. */
  images?: readonly InlineImage[];
}

export type EmailLink = { url: string } | { scheme: string };
export type EmailStatus = 'loading' | 'ready' | 'error';

export const shortcuts = new Set(['j', 'k', 'e', '#', 's', 'u', 'x', '/', 'escape']);

export const maxHeight = 32_768;
export const imageLimits = { count: 32, perImage: 5 * 1024 ** 2, total: 16 * 1024 ** 2 };

export function selectImages(images: readonly InlineImage[] = []) {
  const selected: InlineImage[] = [];
  let total = 0;
  for (const { contentId, contentType, bytes } of images) {
    if (selected.length === imageLimits.count) break;
    if (!bytes.byteLength || bytes.byteLength > imageLimits.perImage || total + bytes.byteLength > imageLimits.total) continue;
    const type = contentType.split(';', 1)[0]!.trim().toLowerCase();
    if (!/^image\/(png|jpe?g|gif|webp|avif|bmp)$/.test(type)) continue;
    selected.push({ contentId, contentType: type === 'image/jpg' ? 'image/jpeg' : type, bytes });
    total += bytes.byteLength;
  }
  return selected;
}

const fullUrl = new Set(['https', 'http', 'mailto', 'tel']);
const disabled = new Set(['javascript', 'vbscript', 'data', 'file', 'blob']);

export function classifyLink(value: string): EmailLink | null {
  const url = URL.parse(value);
  if (!url) return null;
  const scheme = url.protocol.slice(0, -1);
  if (disabled.has(scheme)) return null;
  return fullUrl.has(scheme) ? { url: url.href } : { scheme };
}

export function readLink(data: Record<string, unknown>): EmailLink | null {
  if (typeof data.url === 'string' && !('scheme' in data)) {
    const link = classifyLink(data.url);
    return link && 'url' in link ? link : null;
  }
  const { scheme } = data;
  if ('url' in data || typeof scheme !== 'string' || !/^[a-z][a-z0-9+.-]*$/.test(scheme)) return null;
  return disabled.has(scheme) || fullUrl.has(scheme) ? null : { scheme };
}
