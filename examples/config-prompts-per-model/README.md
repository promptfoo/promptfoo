# config-prompts-per-model (Choose prompts per model)

Route two labeled prompts to GPT-5.4 Mini and only the first prompt to GPT-5.5. Start with one topic to inspect the three configured prompt–provider combinations:

## Select prompts for each model

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example config-prompts-per-model
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set OPENAI_API_KEY before evaluating.
npm run local -- eval -c examples/config-prompts-per-model/promptfooconfig.yaml --filter-first-n 1 --no-share
```

The full 16-topic config has 48 logical OpenAI target evaluations before retries or cache hits. It records outputs without assertions or a separate grader.
