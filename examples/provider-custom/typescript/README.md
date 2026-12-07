# provider-custom/typescript (Custom TypeScript Provider)

Run two authored CSV inputs through `customProvider.ts`, a trusted local TypeScript class that calls OpenAI Chat Completions with `OPENAI_API_KEY`. OpenAI receives the rendered prompts. No assertions are configured in the CSV, so this demonstrates the adapter path rather than grading its answers. Local results and caches may retain inputs and outputs.

## Run the TypeScript provider

```bash
npx promptfoo@latest init --example provider-custom/typescript
cd provider-custom/typescript
npm install promptfoo
export OPENAI_API_KEY=your-key
npx --no-install promptfoo eval --no-share
```
