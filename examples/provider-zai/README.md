# provider-zai (Z.AI GLM Comparison)

Compare three GLM targets on two authored text questions through Z.AI's pay-as-you-go OpenAI-compatible endpoint. The `openai:chat:` provider ID selects a compatible protocol; these prompts and the `ZAI_API_KEY` go to Z.AI, not OpenAI. Six target calls are checked locally with keyword assertions; no model grader is configured.

## Configure the GLM comparison

```bash
npx promptfoo@latest init --example provider-zai
cd provider-zai
export ZAI_API_KEY=your-scoped-key
npx promptfoo@latest eval --no-share
```

`showThinking: false` excludes returned reasoning from the graded answer; it does not disable reasoning or guarantee lower billing. Cost overrides are estimates and may differ from the invoice or cache-discounted rate. Check [Z.AI documentation](https://docs.z.ai/) for current endpoint, model, and pricing terms.
