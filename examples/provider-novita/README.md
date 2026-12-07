# provider-novita (Novita Provider)

Send one question to Novita's configured Llama chat model and check locally whether the response contains `Paris`.

## Test the configured Llama route

```bash
npx promptfoo@latest init --example provider-novita
cd provider-novita
```

Set `NOVITA_API_KEY`, then run:

```bash
npx promptfoo@latest eval --no-share
```

The uncached run sends one prompt to Novita and uses no hosted grader. The substring check does not verify the rest of the answer or general factual accuracy. Results and caches may still be stored locally. See the [Novita provider documentation](https://www.promptfoo.dev/docs/providers/novita/) for options and supported routes.
