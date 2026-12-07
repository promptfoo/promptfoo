# provider-custom/embeddings (Implement a custom embedding provider)

Return a 26-element letter-count vector from `callEmbeddingApi` and use it in a similarity assertion. Echo supplies the target output; the custom provider embeds that output and the reference locally. This deliberately simple vector checks the integration, not semantic similarity.

## Run the local embedding check

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example provider-custom/embeddings
```

After the [checkout setup](../../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/provider-custom/embeddings/promptfooconfig.yaml --no-share
```

The one case compares identical strings. Replace `customProvider.js` with a trusted embedding implementation when you need a meaningful semantic representation.
