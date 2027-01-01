/** Upper bound on `limit` for non-export page requests; must stay >= the UI's largest page-size option. */
export const EVAL_TABLE_MAX_PAGE_SIZE = 1000;

/** URL and API comparisons preserve order and exclude the base eval. */
export function normalizeComparisonIds(ids: string[], evalId?: string | null) {
  return [...new Set(ids.map((id) => id.trim()))].filter((id) => id && id !== evalId);
}
