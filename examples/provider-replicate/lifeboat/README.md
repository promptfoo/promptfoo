# provider-replicate/lifeboat (Historical Replicate Proxy Canary)

Run one authored Echo check with no OpenAI or Replicate endpoint, API key, grader, or dataset. This is a local archive canary; it does not exercise model inference or proxy authentication.

## Run the local marker check

`npx promptfoo@latest init --example provider-replicate/lifeboat` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/provider-replicate/lifeboat/promptfooconfig.yaml --no-share --no-cache --no-write
```

The former proxy/model workflow is held. Do not put real tokens in tracked YAML or restore historical routes until endpoint ownership, current model availability, and destination-scoped credential routing are verified. A hosted comparison would send prompts to both selected vendors and could introduce separate model-grading requests.
