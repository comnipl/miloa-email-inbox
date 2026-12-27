import { BODY_BYTES, cleanMailText, excerpt } from '@inbox/schema';

const omitted = '\n\n… (Message truncated)';

function escape(text: string) {
  return cleanMailText(text)
    .replace(/::(?=(?:image|pdf|audio|video|file)\[)|:(?=entry(?:\[|\{))/g, '$&\u200b')
    .replace(/[\\`*_{}[\]()<>#+.!|~$=-]/g, '\\$&');
}

export function restoreText(body: string, snippet?: string) {
  const bytes = Buffer.byteLength(body);
  if (bytes > BODY_BYTES || /[\uD800-\uDFFF]/u.test(body) || body.trim() !== body) return;
  const truncated = body.endsWith(omitted);
  if (truncated && bytes < BODY_BYTES - 3) return;
  const prefix = truncated ? body.slice(0, -omitted.length) : body;
  const text = prefix.replace(/\\(.)/gs, '$1')
    .replace(/::\u200b(?=(?:image|pdf|audio|video|file)\[)|:\u200b(?=entry(?:\[|\{))/g,
      opener => opener.slice(0, -1));
  if (escape(text) !== prefix) return;
  if (!truncated) return snippet === undefined || excerpt(text) === snippet ? text : undefined;
  return restoreTruncatedDirective(text) + omitted;
}

function restoreTruncatedDirective(text: string) {
  return text.replace(/(:{1,2})\u200b([a-z]*)$/, (end, colons, name) => {
    const names = colons === ':' ? ['entry'] : ['image', 'pdf', 'audio', 'video', 'file', 'entry'];
    return names.some(value => value.startsWith(name)) ? colons + name : end;
  });
}
