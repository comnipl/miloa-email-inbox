import * as v from 'valibot';

export const miloaId = v.pipe(v.string(), v.regex(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/));
