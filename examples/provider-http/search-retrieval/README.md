# provider-http/search-retrieval (Search Retrieval Evaluation)

Measure where an expected site ranks in search or RAG results without calling an LLM. The HTTP provider sends the query through `queryParams` and uses `transformResponse` to extract the results.

```bash
npx promptfoo@latest init --example provider-http/search-retrieval
cd provider-http/search-retrieval
```

## Run offline

Start the local search API. It needs only Node.js.

```bash
node mock-server.mjs
```

In a second terminal, open the same directory and use a placeholder key.

```bash
SEARCHAPI_API_KEY=mock npx promptfoo@latest eval --no-cache
npx promptfoo@latest view
```

## Read the results

All three tests should pass.

- The expected sites rank first and third. `reciprocal-rank.mjs` scores them 1 and 1/3, for a mean reciprocal rank of 2/3. A missing site scores 0. Each `threshold` sets the lowest passing score.
- The third query has no matches. The transform accepts an empty `organic_results` list or the mock's explicit no-results message. It treats a missing list without that message as an error because it could indicate a renamed field.
- To check the error path, repeat the evaluation without `SEARCHAPI_API_KEY`. All three tests should report HTTP 401. A failed search or an explicit `null` result list also produces an error.

The transform keeps only rank, title, link, site, and snippet. It uses the source domain for opaque redirects and leaves the link unchanged. This keeps thumbnails out of the displayed results.

## Use a live API

The example follows the [SearchApi Google Search API](https://www.searchapi.io/docs/google).

1. Change `url` in `promptfooconfig.yaml` to `https://www.searchapi.io/api/v1/search` before setting a real key.
2. Set `SEARCHAPI_API_KEY` in your environment. Keep the key out of the YAML file.
3. Replace the queries and `expectedSite` values. Choose thresholds that allow for changes in live rankings.

By default, the local evaluation database can store the resolved bearer token, and debug files can contain the full response even without `--verbose`. Use this command with a real key to skip history, sharing, caching, and debug files. Read the results in the terminal.

```bash
PROMPTFOO_DISABLE_DEBUG_LOG=true npx promptfoo@latest eval --no-write --no-share --no-cache
```

Some successful searches omit the list without an explicit no-results message. Check your API's empty response format before adapting `transform-response.mjs`. For another search API, also adjust `queryParams` and `auth`. See the [HTTP provider documentation](https://www.promptfoo.dev/docs/providers/http/).
