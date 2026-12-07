# config-node-package (Node Package)

You can run this example with:

```bash
npx promptfoo@latest init --example config-node-package
cd config-node-package
```

This example demonstrates using promptfoo from a Node.js script.

## Prerequisites

- A [supported Node.js version](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support)
- API keys for LLM providers set as environment variables:
  - `OPENAI_API_KEY` - Get from [OpenAI API keys page](https://platform.openai.com/api-keys)
  - `ANTHROPIC_API_KEY` - Get from [Anthropic Console](https://console.anthropic.com/) (optional)

You can set these in a `.env` file:

```text
OPENAI_API_KEY=sk-your-key-here
ANTHROPIC_API_KEY=sk-ant-your-key-here
```

## Running the Example

1. Install dependencies:

```bash
npm install
```

2. Execute the script:

```bash
node full-eval.js
```

## Expected Results

The configured model providers receive their prompts, and any selected model grader can receive responses separately. The script prints the full evaluation summary to the terminal and writes it to `output.json`; it also enables local evaluation persistence. Treat terminal logs, exported JSON, and the local database as sensitive. Review any sharing configuration separately.

The script will:

- Run evaluations programmatically using the promptfoo Node.js API
- Save results to `output.json`
- Display evaluation metrics in the console
- Allow you to view detailed results with `npx promptfoo@latest view`
