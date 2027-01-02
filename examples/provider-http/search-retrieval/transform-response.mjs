function toResult(row, index) {
  const link = row?.link;
  const url = typeof link === 'string' && /^https?:\/\//i.test(link) && URL.parse(link);
  if (!url) {
    return [];
  }

  // Opaque redirects name the original site in domain.
  const site = row.link_token ? row.domain : url.hostname;
  return [
    {
      rank: index + 1,
      title: typeof row.title === 'string' ? row.title : link,
      link,
      site: typeof site === 'string' ? site.replace(/^www\./, '') : '',
      snippet: typeof row.snippet === 'string' ? row.snippet : '',
    },
  ];
}

// Override the HTTP provider's raw body so it isn't saved alongside the output.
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

  const rows = json.organic_results;
  if (json.error !== undefined) {
    // Only the known no-match response can omit the list.
    if (
      json.error === "Google didn't return any results." &&
      (rows === undefined || (Array.isArray(rows) && rows.length === 0))
    ) {
      return { output: [], raw: undefined };
    }
    return fail('the API reported an error');
  }
  if (!Array.isArray(rows)) {
    return fail('organic_results is not a list');
  }
  const output = rows.flatMap(toResult);
  if (rows.length && !output.length) {
    return fail('no result has a usable link');
  }
  return { output, raw: undefined };
}
