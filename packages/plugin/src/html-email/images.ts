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

function rewriteCandidates(set: string, resolve: (value: string) => string) {
  const candidates = [];
  for (const [, url, descriptor = ''] of set.matchAll(/(?:^|,)\s*([^,\s](?:\S*[^,\s])?)(\s+[^,]*)?(?=,|$)/g)) {
    const src = resolve(url!);
    if (src) candidates.push(src + descriptor);
  }
  return candidates.join(', ');
}

export function prepareImages(root: Element, images: InlineImage[]) {
  const resolve = imageResolver(images);
  for (const node of root.querySelectorAll('[src], [background], [srcset]')) {
    for (const name of ['src', 'background', 'srcset']) {
      const value = node.getAttribute(name);
      if (!value) continue;
      const src = name === 'srcset' ? rewriteCandidates(value, resolve) : resolve(value);
      if (src) node.setAttribute(name, src);
      else node.removeAttribute(name);
    }
  }

  const rewrite = (css: string) => css
    .replace(/url\(\s*((?:cid:|http:)[^"'\s)]+)\s*\)/gi, (_, url) => `url(${resolve(url)})`)
    .replace(/((?:url\(|image-set\(|,)\s*)(["'])((?:cid:|http:).*?)\2/gi,
      (_, prefix, quote, url) => prefix + quote + resolve(url) + quote);
  for (const style of root.querySelectorAll('style')) style.textContent = rewrite(style.textContent);
  for (const node of [root, ...root.querySelectorAll('[style]')]) {
    const css = node.getAttribute('style');
    if (css) node.setAttribute('style', rewrite(css));
  }
}
