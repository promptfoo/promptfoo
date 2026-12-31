---
title: SerpApi
description: Evaluate search results with SerpApi in promptfoo. Compare engines, check that expected sources rank, and score retrieved snippets with RAG assertions.
sidebar_position: 43
---

# SerpApi

`serpapi:<engine>` sends the rendered prompt as a search query to [SerpApi](https://serpapi.com/search-api) and returns the organic results. Use it to test the retrieval step of a RAG app or agent separately from the model.

Set `SERPAPI_API_KEY` to your [API key](https://serpapi.com/manage-api-key), then choose an engine:

```yaml title="promptfooconfig.yaml"
prompts:
  - '{{query}}'

providers:
  - serpapi:search_index
  - id: serpapi:google_light
    config:
      params:
        gl: us
        hl: en

tests:
  - vars:
      query: PostgreSQL row level security documentation
    assert:
      - type: javascript
        value: output.slice(0, 5).some(({ link }) => link?.includes('postgresql.org'))
```

Any engine that takes a `q` parameter and returns `organic_results` works, including `google`, `bing`, `google_scholar` and `google_patents`. Other engines return an error.

## Output

The output is an array of results with `title`, `link`, `snippet` and `date`. Fields the engine does not return are omitted. A search with no matches returns an empty array. `metadata.searchId` identifies the search in SerpApi.

To score the results with a [context assertion](/docs/configuration/expected-outputs/model-graded/context-relevance), extract the snippets:

```yaml
assert:
  - type: context-relevance
    contextTransform: output.map(({ snippet }) => snippet).filter(Boolean)
    threshold: 0.5
```

`context-relevance` also needs a `query` variable, as in the config above.

## Configuration

- `params` adds [engine parameters](https://serpapi.com/search-api) such as `gl`, `hl` or `num`. The provider sets `engine`, `q`, `output` and `api_key`.
- `apiKey` sets the key directly instead of through the environment.
- `apiKeyEnvar` selects a different environment variable for authentication.
- `maxRetries` limits [retries](/docs/configuration/rate-limits). Set it to `0` to fail immediately on HTTP 429, which SerpApi also returns when an account has no searches left.

Promptfoo caches results unless you use `--no-cache`. Searches with no matches run again each time, because SerpApi reports them with an `error` message and promptfoo does not cache those responses.

## Data handling

Each rendered prompt is sent to SerpApi, which stores search parameters and results by default. Accounts with [ZeroTrace Mode](https://serpapi.com/zero-trace-mode) can set `zero_trace: true` under `params` to skip that storage. Promptfoo removes the API key from errors and does not follow redirects.
