import { BODY_BYTES, cleanMailText, neutralizeDirectives, SNIPPET_BYTES, truncateUtf8 } from '@inbox/schema';
import { Parser } from 'htmlparser2';

const OMITTED = '\n\n… (Message truncated)';
const blocks = new Set([
  'address', 'article', 'blockquote', 'br', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'p', 'pre', 'section', 'td', 'th', 'tr',
]);
const hidden = new Set(['script', 'style', 'template', 'title']);

function extractHtml(html: string, cids: Set<string>): string {
  let text = '';
  let omittedText = false;
  let hiddenDepth = 0;
  let quoted = 0;
  let style = false;

  function record(url: string) {
    url = url.trim();
    if (!/^cid:/i.test(url)) return;
    try {
      cids.add(cleanMailText(decodeURIComponent(url.slice(4))));
    } catch {
      return;
    }
  }

  function css(value: string) {
    for (const match of value.matchAll(/url\(\s*['"]?(cid:[^'")\s]+)['"]?\s*\)/gi)) record(match[1]!);
  }

  function newline() {
    if (text && text.length <= BODY_BYTES && !text.endsWith('\n')) text += '\n';
  }

  new Parser({
    onopentag(name, attrs) {
      if (hidden.has(name)) hiddenDepth++;
      if (name === 'style') style = true;
      if (hiddenDepth) return;
      if (blocks.has(name)) newline();
      if (name === 'blockquote') quoted++;
      if (name === 'img' || name === 'source') {
        if (attrs.src) record(attrs.src);
        for (const [item] of attrs.srcset?.matchAll(/[^,]+/g) ?? []) {
          record(item.trim().split(/\s+/, 1)[0]!);
        }
      }
      if (attrs.background) record(attrs.background);
      if (attrs.style) css(attrs.style);
    },
    onclosetag(name) {
      if (hidden.has(name)) hiddenDepth--;
      if (name === 'style') style = false;
      if (hiddenDepth) return;
      if (blocks.has(name)) newline();
      if (name === 'blockquote') quoted--;
    },
    ontext(value) {
      if (style) css(value);
      if (hiddenDepth || omittedText) return;
      if (text.length > BODY_BYTES) {
        omittedText = /\S/.test(value);
        return;
      }
      const line = value.replace(/\s+/g, ' ');
      if (!text || text.endsWith('\n')) {
        if (!line.trimStart()) return;
        if (quoted) text += '> ';
        text += line.trimStart();
      } else {
        text += line;
      }
    },
  }).end(html);
  return omittedText ? text : text.trimEnd();
}

function markdown(text: string): string {
  const safe = neutralizeDirectives(cleanMailText(text.slice(0, BODY_BYTES + 1)))
    .replace(/[\\`*_{}[\]()<>#+.!|~$=-]/g, '\\$&');
  if (truncateUtf8(safe, BODY_BYTES) === safe) return safe;
  let prefix = truncateUtf8(safe, BODY_BYTES - new TextEncoder().encode(OMITTED).length);
  let end = prefix.length;
  while (end && prefix[end - 1] === '\\') end--;
  if ((prefix.length - end) % 2) prefix = prefix.slice(0, -1);
  return prefix + OMITTED;
}

function excerpt(text: string): string {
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

export function mailText(plain = '', html = '') {
  const cids = new Set<string>();
  const extracted = html ? extractHtml(html, cids) : '';
  const text = /[^\s\u200b\u200c\u200d]/u.test(plain) ? plain.trim() : extracted;
  return { body: markdown(text), snippet: excerpt(text), cids };
}
