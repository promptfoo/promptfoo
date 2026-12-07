# provider-cohere (Cohere)

Ask Command A for a fictional ticket color and compare its answer with `violet` using Cohere Embed v3. Similarity is a numerical comparison, not proof that the answer is correct.

## Configure generation and embeddings

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout:

```bash
npx promptfoo@latest init --example provider-cohere
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set COHERE_API_KEY privately before evaluating.
npm run local -- eval -c examples/provider-cohere/promptfooconfig.yaml --no-share
```

An uncached run makes one Cohere text-generation call and up to two Cohere embedding calls, one for the expected answer and one for the output. The embedding provider receives both strings. Evaluation results may still be stored locally.

To try an authored chat history with two locally checked follow-up questions, run:

```bash
npm run local -- eval -c examples/provider-cohere/complex_config.yaml --no-share
```

That config makes two logical Cohere target evaluations and uses no embedding or model grader. Retries, reruns, and cache settings can change the number of upstream requests.
