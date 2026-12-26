# provider-ainestra (Ainestra Cloud)

This example compares multiple models from different vendors side-by-side through [Ainestra Cloud](https://ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-example) using promptfoo's generic OpenAI-compatible provider (`openai:chat:<model>` + `apiBaseUrl`) and a single `AINESTRA_API_KEY`.

Run this example with:

```bash
npx promptfoo@latest init --example provider-ainestra
cd provider-ainestra
```

## Setup

1. Create an API key at [Ainestra Cloud](https://ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-example).
2. Export your API key:

   ```bash
   export AINESTRA_API_KEY=your_api_key_here
   ```

3. Run the evaluation:

   ```bash
   npx promptfoo@latest eval
   ```

For more options (including OpenAI image generation and Anthropic Messages routing), see the [Ainestra Cloud provider guide](https://www.promptfoo.dev/docs/providers/ainestra) and [Ainestra Cloud API docs](https://docs.ainestracloud.com/?utm_source=promptfoo&utm_medium=integration&utm_campaign=provider-example).
