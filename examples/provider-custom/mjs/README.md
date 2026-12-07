# provider-custom/mjs (Custom ES Module Provider)

Load the trusted `customProvider.mjs` class and submit two authored CSV rows to OpenAI Chat Completions. The module reads `OPENAI_API_KEY` and sends the rendered prompts to OpenAI; this is not a local mock. The CSV has no assertions, so a completed row does not establish response quality. Results and provider cache entries may retain prompts and outputs.

## Run the JavaScript provider

```bash
npx promptfoo@latest init --example provider-custom/mjs
cd provider-custom/mjs
npm install promptfoo
export OPENAI_API_KEY=your-key
npx --no-install promptfoo eval --no-share
```
