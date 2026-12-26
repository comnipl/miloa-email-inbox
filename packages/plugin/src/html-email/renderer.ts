import DOMPurify from 'dompurify';
import { prepareImages } from './images';
import { classifyLink, maxHeight, shortcuts } from './protocol';
import type { InlineImage } from './protocol';

function prepareLinks(root: Element) {
  for (const node of root.querySelectorAll<HTMLElement>('[href]')) {
    const link = classifyLink(node.getAttribute('href')!);
    if (!link || !node.matches('a, area')) {
      node.removeAttribute('href');
      continue;
    }
    if ('url' in link) {
      const destination = new URL(link.url);
      node.title = destination.href;
      const text = node.textContent.trim();
      const shown = URL.parse(text.includes('://') ? text : 'https://' + text);
      if (destination.host && shown?.host.includes('.') && shown.host !== destination.host) {
        node.append(document.createTextNode(' (' + destination.host + ')'));
      }
    }
    node.setAttribute('href', '#');
    node.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (event.isTrusted) parent.postMessage({ type: 'email:link', ...link }, '*');
    });
    node.addEventListener('auxclick', event => event.preventDefault());
  }
}

function resetViewportHeight(style: CSSStyleDeclaration) {
  for (const name of ['height', 'min-height', 'max-height', 'block-size', 'min-block-size', 'max-block-size']) {
    if (/[0-9][sld]?v(?:h|b|min|max)\b/i.test(style.getPropertyValue(name))) style.removeProperty(name);
  }
}

function resetRules(rules: CSSRuleList) {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) resetViewportHeight(rule.style);
    if (rule instanceof CSSGroupingRule) resetRules(rule.cssRules);
  }
}

function fitContent() {
  for (const node of document.querySelectorAll<HTMLElement>('[style]')) resetViewportHeight(node.style);
  for (const sheet of document.styleSheets) resetRules(sheet.cssRules);
  const root = document.documentElement;
  for (const node of [root, document.body]) {
    node.style.setProperty('height', 'auto', 'important');
    node.style.setProperty('min-height', '0', 'important');
    node.style.setProperty('max-height', 'none', 'important');
    node.style.setProperty('color-scheme', 'light', 'important');
  }
  root.style.setProperty('display', 'flow-root', 'important');
  root.style.setProperty('overflow', 'auto', 'important');

  let last = 0;
  const measure = () => {
    const scrollbar = window.innerHeight - root.clientHeight;
    const height = Math.max(1, Math.min(maxHeight, Math.ceil(root.getBoundingClientRect().height) + scrollbar));
    if (height === last) return;
    last = height;
    parent.postMessage({ type: 'email:height', height }, '*');
  };
  measure();
  new ResizeObserver(measure).observe(root);
  window.addEventListener('resize', measure);
}

function prepareStyle(css: string) {
  // DOMPurify drops stylesheets with markup-like text. CSS comparisons need a literal < delimiter.
  const tokens = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\([^"'()]*\)|<!--|-->|<(?=[/\w!])/gi;
  return css.replace(tokens, token => {
    if (token === '<!--' || token === '-->') return ' ';
    if (token === '<') return '< ';
    return token.replaceAll('<', '\\3c ');
  });
}

function render(html: string, images: InlineImage[]) {
  const purifier = DOMPurify(window);
  purifier.addHook('uponSanitizeElement', (node, { tagName }) => {
    if (tagName === 'style' && node.textContent) {
      node.textContent = prepareStyle(node.textContent);
    }
  });
  const clean = purifier.sanitize(html, {
    USE_PROFILES: { html: true },
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    ADD_URI_SAFE_ATTR: ['href'],
    FORBID_TAGS: [
      'script', 'iframe', 'object', 'embed', 'link', 'base', 'meta', 'form', 'input', 'button',
      'select', 'optgroup', 'option', 'textarea', 'fieldset', 'legend', 'label', 'datalist', 'output',
      'template', 'audio', 'video', 'track',
    ],
    FORBID_ATTR: ['ping', 'target', 'download', 'autofocus', 'tabindex', 'contenteditable', 'accesskey'],
  });
  const body = clean?.querySelector('body');
  if (!clean || !body) throw new Error('Missing email body');
  prepareLinks(clean);
  prepareImages(clean, images);
  for (const name of ['dir', 'lang', 'class', 'style']) {
    const value = clean.getAttribute(name);
    if (value !== null) document.documentElement.setAttribute(name, value);
  }
  const defaults = document.createElement('style');
  defaults.textContent = 'html {background:white; font-family:sans-serif} body {margin:0}';
  document.head.append(defaults, ...clean.querySelectorAll('head style'));
  document.body.replaceWith(body);
  fitContent();
}

export function startEmailRenderer() {
  document.addEventListener('keydown', event => {
    const key = event.key.toLowerCase();
    if (!event.isTrusted || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || !shortcuts.has(key)) return;
    event.preventDefault();
    parent.postMessage({ type: 'email:shortcut', key }, '*');
  });
  const receive = ({ source, data }: MessageEvent) => {
    if (source !== parent || data?.type !== 'email:render' || typeof data.html !== 'string' || !Array.isArray(data.images)) return;
    window.removeEventListener('message', receive);
    try {
      render(data.html, data.images);
    } catch {
      parent.postMessage({ type: 'email:error' }, '*');
    }
  };
  window.addEventListener('message', receive);
  parent.postMessage({ type: 'email:ready' }, '*');
}
