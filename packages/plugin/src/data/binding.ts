import { emailTag, parseEmailIds, resolveEmailTag, type Tag } from '@inbox/schema';

export function emailBinding(tags: readonly Tag[], config: unknown, selectedTagId?: string) {
  const settings = config && typeof config === 'object' ? config : {};
  const saved = selectedTagId === undefined && 'emailIds' in settings
    ? parseEmailIds(settings.emailIds) : undefined;
  const id = selectedTagId ?? saved?.tagId;
  const matches = tags.filter(tag => tag.kind === 'tag' && (id ? tag.id === id : tag.name === emailTag.name));
  if (matches.length !== 1 || !matches[0]) throw new Error('Missing or ambiguous Email tag');
  const ids = resolveEmailTag(matches[0], saved);
  return { ids, draft: { ...settings, emailIds: ids } };
}
