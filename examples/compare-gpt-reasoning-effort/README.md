# compare-gpt-reasoning-effort (Compare reasoning effort)

Try GPT-6 Luna with reasoning effort set to `none` and `medium` on four tasks. Both providers use the same prompt, verbosity, and output limit; the checks compare their final answers with local expectations.

## Compare reasoning effort settings

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example compare-gpt-reasoning-effort
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `OPENAI_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/compare-gpt-reasoning-effort/promptfooconfig.yaml --no-cache --no-share
```

An uncached run makes eight OpenAI target requests before retries. No separate model grader is configured. Use the results to compare measured latency and estimated cost for these cases; they do not establish a general quality or speed advantage.
