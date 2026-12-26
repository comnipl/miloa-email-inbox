import type { FieldConfiguration, FieldDefinition, Tag } from '@comnipl/miloa-plugin-contract';
import * as v from 'valibot';
import { miloaId } from './id';
import emailTag from '../email-tag.json';

export type { FieldDefinition, FieldValues, Tag } from '@comnipl/miloa-plugin-contract';
export { emailTag };

export type EmailField = keyof typeof emailTag.fields;

const emailIds = v.pipe(
  v.strictObject({
    tagId: miloaId,
    fields: v.strictObject(v.entriesFromList(Object.keys(emailTag.fields) as EmailField[], miloaId)),
    direction: v.strictObject({ Inbound: miloaId, Outbound: miloaId }),
    inlineAssets: v.strictObject({ contentId: miloaId, file: miloaId }),
  }),
  v.check(ids => {
    const fields = [...Object.values(ids.fields), ...Object.values(ids.inlineAssets)];
    return new Set(fields).size === fields.length && ids.direction.Inbound !== ids.direction.Outbound;
  }, 'Duplicate field or variant ID'),
);

export type EmailIds = v.InferOutput<typeof emailIds>;
export type Direction = keyof EmailIds['direction'];

export function parseEmailIds(input: unknown): EmailIds {
  return v.parse(emailIds, input);
}

type Template = {
  name: string;
  kind: string;
  required?: boolean;
  variants?: string[];
  element?: string;
  fields?: Record<string, Template>;
};

function scalar(kind: string): FieldConfiguration {
  switch (kind) {
    case 'text':
    case 'boolean':
    case 'date_time':
      return { kind };
    case 'file':
      return { kind, extensions: [] };
    default:
      throw new Error(`Unknown Email field kind: ${kind}`);
  }
}

function configuration(spec: Template, newId: () => string): FieldConfiguration {
  if (spec.variants) {
    return {
      kind: 'enum',
      variants: spec.variants.map(label => ({ variant_id: newId(), label, fields: [] })),
    };
  }
  if (spec.element) {
    const element: FieldConfiguration = spec.fields
      ? { kind: 'object', fields: completeFields(spec.fields, [], newId) }
      : scalar(spec.element);
    return { kind: 'array', element };
  }
  return scalar(spec.kind);
}

function completeFields(
  templates: Record<string, Template>,
  existing: readonly FieldDefinition[],
  newId: () => string,
): readonly FieldDefinition[] {
  const fields = [...existing];
  let order = Math.max(-1, ...fields.map(field => field.order));
  for (const spec of Object.values(templates)) {
    const index = fields.findIndex(field => field.name === spec.name);
    const field = fields[index];
    if (!field) {
      fields.push({
        field_id: newId(), name: spec.name, order: ++order, is_required: spec.required ?? false,
        configuration: configuration(spec, newId),
      });
    } else if (spec.fields && field.configuration.kind === 'array' && field.configuration.element.kind === 'object') {
      const element = field.configuration.element;
      const nested = completeFields(spec.fields, element.fields, newId);
      if (nested !== element.fields) {
        fields[index] = { ...field, configuration: { kind: 'array', element: { ...element, fields: nested } } };
      }
    }
  }
  return fields.every((field, i) => field === existing[i]) ? existing : fields;
}

export function completeEmailFields(existing: readonly FieldDefinition[], newId: () => string) {
  const fields = completeFields(emailTag.fields, existing, newId);
  const from = existing.find(field => field.name === emailTag.fields.fromAddress.name);
  if (!from || existing.some(field => field.name === emailTag.fields.subject.name)) return fields;
  const subject = fields.find(field => field.name === emailTag.fields.subject.name)!;
  const ordered = fields.filter(field => field !== subject).map(field =>
    field.order >= from.order ? { ...field, order: field.order + 1 } : field);
  ordered.splice(existing.indexOf(from), 0, { ...subject, order: from.order });
  return ordered;
}

export function newEmailTag(newId: () => string): Pick<Tag, 'name' | 'fields' | 'derives'> {
  const fields = completeEmailFields([], newId);
  const subject = fields.find(field => field.name === emailTag.fields.subject.name)!;
  return {
    name: emailTag.name, fields,
    derives: { title_derive: [{ t: 'field', path: [subject.field_id] }] },
  };
}

function resolveFields<T extends Record<string, Template>>(
  specs: T,
  fields: readonly FieldDefinition[],
  saved?: Record<keyof T, string>,
) {
  const ids = {} as Record<keyof T, string>;
  for (const key in specs) {
    const spec = specs[key]!;
    const matches = fields.filter(field => saved ? field.field_id === saved[key] : field.name === spec.name);
    const field = matches[0];
    if (!field || matches.length !== 1) throw new Error(`Missing or ambiguous field: ${spec.name}`);
    const config = field.configuration;
    if (config.kind !== spec.kind || (config.kind === 'array' && config.element.kind !== spec.element)
      || (spec.required && !field.is_required)) {
      throw new Error(`Incompatible field: ${spec.name}`);
    }
    ids[key] = field.field_id;
  }
  return ids;
}

export function resolveEmailTag(
  tag: Pick<Tag, 'id' | 'kind' | 'fields' | 'computed'>,
  saved?: EmailIds,
): EmailIds {
  if (saved && saved.tagId !== tag.id) throw new Error('Saved IDs belong to a different tag');
  if (tag.kind !== 'tag') throw new Error('Email must be a tag');
  const fields = resolveFields(emailTag.fields, tag.fields, saved?.fields);
  for (const id of Object.values(fields)) {
    if (tag.computed?.[id]) throw new Error(`Cannot write computed Email field: ${id}`);
  }
  const direction = tag.fields.find(field => field.field_id === fields.direction)?.configuration;
  const assets = tag.fields.find(field => field.field_id === fields.inlineAssets)?.configuration;
  if (direction?.kind !== 'enum' || assets?.kind !== 'array' || assets.element.kind !== 'object') {
    throw new Error('Invalid Email schema');
  }
  const variantId = (label: Direction) => {
    const variants = direction.variants.filter(variant =>
      saved ? variant.variant_id === saved.direction[label] : variant.label === label);
    if (variants.length !== 1 || !variants[0]) throw new Error(`Missing or ambiguous Direction: ${label}`);
    return variants[0].variant_id;
  };
  return {
    tagId: tag.id,
    fields,
    direction: { Inbound: variantId('Inbound'), Outbound: variantId('Outbound') },
    inlineAssets: resolveFields(emailTag.fields.inlineAssets.fields, assets.element.fields, saved?.inlineAssets),
  };
}
