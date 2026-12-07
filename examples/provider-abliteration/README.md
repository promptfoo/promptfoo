# provider-abliteration (Abliteration)

Ask Abliteration Large V2 to identify two synthetic security weaknesses. Local equality checks compare the responses with the expected CWE identifiers; they do not establish general security expertise.

## Evaluate the authored security cases

```bash
npx promptfoo@latest init --example provider-abliteration
cd provider-abliteration
```

Set `ABLIT_KEY` to a key authorized for `abliterated-model-large-v2`, then run:

```bash
npx promptfoo@latest eval --no-share
```

The two uncached rows send their prompts to Abliteration. No hosted grader is configured. `--no-share` disables automatic Cloud sharing; local results and response caches can still retain the data. Add `--no-cache` for a fresh run, which can incur new charges.

See the [Abliteration provider documentation](https://www.promptfoo.dev/docs/providers/abliteration/) for reasoning settings and the base model's image example.
