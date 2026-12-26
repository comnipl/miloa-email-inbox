import DOMPurify from 'dompurify';
import { classifyLink, maxHeight } from './protocol';
import type { InlineImage } from './protocol';

function imageResolver(images: InlineImage[]) {
  const urls = new Map(images.map(({ contentId, contentType, bytes }) => [
    contentId, URL.createObjectURL(new Blob([bytes], { type: contentType })),
  ]));
  return (value: string) => {
    const src = value.trim();
    if (!/^cid:/i.test(src)) return src.replace(/^http:/i, 'https:');
    try {
      return urls.get(decodeURIComponent(src.slice(4))) ?? '';
    } catch {
      return '';
    }
  };
}

function prepareImages(root: Element, images: InlineImage[]) {
  const resolve = imageResolver(images);
  for (const node of root.querySelectorAll('[src], [background], [srcset]')) {
    for (const name of ['src', 'background']) {
      const value = node.getAttribute(name);
      if (!value) continue;
      const src = resolve(value);
      if (src) node.setAttribute(name, src);
      else node.removeAttribute(name);
    }
    const set = node.getAttribute('srcset');
    if (set) {
      const candidates = set.replace(/(^|,)\s*((?:http:|cid:)[^,\s]*)/gi,
        (_, separator, url) => separator + resolve(url));
      node.setAttribute('srcset', candidates);
    }
  }

  const rewrite = (css: string) => css.replace(/url\(\s*(['"]?)((?:cid:|http:)[^'")\s]+)\1\s*\)/gi,
    (_, quote, url) => `url(${quote}${resolve(url)}${quote})`);
  for (const style of root.querySelectorAll('style')) style.textContent = rewrite(style.textContent);
  for (const node of root.querySelectorAll('[style]')) node.setAttribute('style', rewrite(node.getAttribute('style')!));
}

function prepareLinks(root: Element) {
  for (const node of root.querySelectorAll<HTMLElement>('[href]')) {
    const link = classifyLink(node.getAttribute('href')!);
    node.removeAttribute('href');
    if (!link || !node.matches('a, area')) continue;
    node.tabIndex = 0;
    node.setAttribute('role', 'link');
    const activate = (event: Event) => {
      event.preventDefault();
      if (event.isTrusted) parent.postMessage({ type: 'email:link', ...link }, '*');
    };
    node.addEventListener('click', activate);
    node.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.repeat) activate(event);
    });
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
  new ResizeObserver(() => {
    const height = Math.max(1, Math.min(maxHeight, Math.ceil(root.getBoundingClientRect().height)));
    if (height === last) return;
    last = height;
    parent.postMessage({ type: 'email:height', height }, '*');
  }).observe(root);
}

function render(html: string, images: InlineImage[]) {
  const clean = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    ADD_URI_SAFE_ATTR: ['href'],
    FORBID_TAGS: [
      'script', 'iframe', 'object', 'embed', 'link', 'base', 'meta', 'form', 'input', 'button',
      'select', 'option', 'textarea', 'fieldset', 'datalist', 'output', 'template', 'audio', 'video',
    ],
    FORBID_ATTR: ['ping', 'autofocus', 'tabindex', 'contenteditable', 'accesskey'],
  });
  const body = clean?.querySelector('body');
  if (!clean || !body) throw new Error('Missing email body');
  prepareLinks(clean);
  prepareImages(clean, images);
  const defaults = document.createElement('style');
  defaults.textContent = 'html {background:white} body {margin:0} :where(a[role=link]) {cursor:pointer;color:blue;text-decoration:underline}';
  document.head.append(defaults, ...clean.querySelectorAll('head style'));
  document.body.replaceWith(body);
  fitContent();
}

export function startEmailRenderer() {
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
