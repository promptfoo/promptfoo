import { toUSVString } from 'node:util';

import { sql } from 'drizzle-orm';

/** Bind a selection of evaluation IDs as a single SQLite parameter for IN queries. */
export function selectEvalIds(ids: readonly string[]) {
  // Match libSQL's UTF-8 string bindings for IDs containing unpaired surrogates.
  return sql`(SELECT value FROM json_each(${JSON.stringify(ids.map(toUSVString))}))`;
}
