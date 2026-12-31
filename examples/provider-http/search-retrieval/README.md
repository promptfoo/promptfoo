# provider-http/search-retrieval (Search Retrieval Evaluation)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-http/search-retrieval
cd provider-http/search-retrieval
```

This example scores the retrieval step of a search or RAG application on its own, without an LLM. It calls a JSON search API with `queryParams`, maps the response with `transformResponse`, and checks where the expected site ranks.

## Run offline

Start the mock search API. It needs no packages or account:

```bash
node mock-server.mjs
```

In another terminal, run the evaluation with any placeholder key:

```bash
SEARCHAPI_API_KEY=mock npx promptfoo@latest eval --no-cache
npx promptfoo@latest view
```

## What it checks

- **Ranking**: `reciprocal-rank.mjs` scores 1 for first place, 1/2 for second, and 0 when `expectedSite` is missing. Set `threshold` to the lowest acceptable score. The average of the `reciprocal-rank` metric is the mean reciprocal rank (MRR).
- **Empty results**: a query with no matches returns an empty list.
- **Errors**: a rejected key, a failed search, or an unexpected response marks the test as errored. It is never scored as an empty result. To see this, run the evaluation without `SEARCHAPI_API_KEY`.

`transform-response.mjs` keeps only the rank, title, link, site, and snippet. Saved results leave out the rest of the response, such as inline base64 thumbnails. Debug logs (`--verbose`) still contain the full response.

## Use a live API

The request and response fields follow the [SearchApi Google Search API](https://www.searchapi.io/docs/google).

1. Set `SEARCHAPI_API_KEY` in your environment. Do not put the key in `promptfooconfig.yaml`.
2. Change `url` in `promptfooconfig.yaml` to `https://www.searchapi.io/api/v1/search`.
3. Replace the test queries and `expectedSite` values with your own. Live rankings change, so choose thresholds that allow for some movement.

Some Google links are opaque redirects. The transform scores those rows by the source site named in the response and leaves the link unchanged.

For another search API, change `queryParams`, `auth`, and the field names in `transform-response.mjs`. See the [HTTP provider documentation](https://www.promptfoo.dev/docs/providers/http/) for the available options.
