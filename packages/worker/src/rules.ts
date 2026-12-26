import type { Rule } from '@inbox/schema';
import type { ParsedMail } from './parseMail';

export function applyRules(rules: Rule[], mail: ParsedMail, account: string) {
  const tags = new Set<string>();
  const flags = { archive: false, read: false, star: false };
  for (const rule of rules) {
    const matches = rule.all.every(condition => {
      const field = condition.field;
      const value = field === 'account' ? account : mail[field];
      const values = Array.isArray(value) ? value : [value];
      return values.some(item => {
        if (!item) return false;
        if (condition.op === 'exists') return true;
        const actual = field === 'messageId' ? item : item.toLowerCase();
        const expected = field === 'messageId' ? condition.value : condition.value.toLowerCase();
        if (condition.op === 'domain') return actual.endsWith('@' + expected);
        return condition.op === 'equals' ? actual === expected : actual.includes(expected);
      });
    });
    if (matches) for (const action of rule.actions) {
      if (action.type === 'addTag') tags.add(action.tagId);
      else flags[action.type] = true;
    }
  }
  return { ...flags, tags: [...tags] };
}
