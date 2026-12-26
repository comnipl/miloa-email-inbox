import { expect, test } from 'vitest';
import { classifyLink, readLink, selectImages } from './protocol';

test('only absolute web, email and telephone destinations reach the caller in full', () => {
  for (const url of ['http://example.test/', 'https://example.test/path', 'mailto:a@example.test', 'tel:+1234']) {
    expect(classifyLink(url)).toEqual({ url });
    expect(readLink({ url })).toEqual({ url });
  }
  for (const url of ['/relative', '//example.test/', '#hash', 'JaVa\nScript:0', 'data:text/html,test', 'file:///a', 'blob:null/id']) {
    expect(classifyLink(url)).toBeNull();
    expect(readLink({ url })).toBeNull();
  }
  expect(classifyLink('My-App:private')).toEqual({ scheme: 'my-app' });
  for (const scheme of ['my-app', 'ftp', 'ws', 'wss']) {
    expect(classifyLink(scheme + '://example.test/secret')).toEqual({ scheme });
    expect(readLink({ scheme })).toEqual({ scheme });
  }
  for (const value of [
    { scheme: 'javascript' }, { scheme: 'mailto' }, { scheme: 'other:private' },
    { url: 'my-app:private' }, { url: 'https://example.test', scheme: 'my-app' }, { url: {} },
  ]) expect(readLink(value)).toBeNull();
});

test('send only raster bytes within the per-image, aggregate and count limits', () => {
  const image = (size: number) => ({
    bytes: new ArrayBuffer(size), contentId: 'logo', contentType: 'image/png',
  });
  const mib = 1024 ** 2;
  const large = image(5 * mib);
  const small = image(mib);
  const attachment = { ...small, fileId: 'private' };
  const selected = selectImages([
    { ...small, contentType: 'image/svg+xml' }, image(5 * mib + 1), large, large, large,
    image(mib + 1), attachment, image(1),
  ]);
  expect(selected).toEqual([large, large, large, small]);
  expect(selectImages(Array(33).fill(image(1)))).toHaveLength(32);
});

test('normalize JPEG and MIME parameters and skip detached buffers', () => {
  const bytes = new ArrayBuffer(1);
  const detached = new ArrayBuffer(1);
  structuredClone(detached, { transfer: [detached] });
  const logo = { contentType: 'image/jpeg', contentId: 'logo', bytes };
  expect(selectImages([
    { ...logo, bytes: detached }, { ...logo, contentType: 'image/jpg' },
    { ...logo, contentType: 'IMAGE/JPEG; name=logo.jpg' },
  ])).toEqual([logo, logo]);
});
