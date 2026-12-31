const NO_RESULTS = /didn't return any results/i;

function siteOf(row) {
  // Some links are opaque redirects; those rows name their source site in `domain`.
  if (row.link_token) {
    return typeof row.domain === 'string' ? row.domain.replace(/^www\./, '') : '';
  }
  return new URL(row.link).hostname.replace(/^www\./, '');
}

function toResult(row, index) {
  if (typeof row?.link !== 'string' || !/^https?:\/\//i.test(row.link) || !URL.canParse(row.link)) {
    return [];
  }
  return [
    {
      rank: index + 1,
      title: typeof row.title === 'string' ? row.title : row.link,
      link: row.link,
      site: siteOf(row),
      snippet: typeof row.snippet === 'string' ? row.snippet : '',
    },
  ];
}

// Returning `error` marks the test as errored, so an outage is never scored as an
// empty result. Error text and `raw` leave out the response body, which can be
// large (inline base64 thumbnails) and would otherwise be saved with the results.
const fail = (message) => ({ error: `Search failed: ${message}`, raw: undefined });

export default function transformResponse(json, _text, { response }) {
  if (response.status !== 200) {
    return fail(`HTTP ${response.status}`);
  }
  if (!json || typeof json !== 'object') {
    return fail('response is not a JSON object');
  }
  if (json.search_metadata?.status !== 'Success') {
    return fail('search did not complete');
  }
  if (json.error && !NO_RESULTS.test(json.error)) {
    return fail('the API reported an error');
  }

  const rows = json.organic_results ?? [];
  if (!Array.isArray(rows)) {
    return fail('organic_results is not a list');
  }
  const output = rows.flatMap(toResult);
  if (rows.length && !output.length) {
    return fail('no result has a usable link');
  }
  return { output, raw: output };
}
