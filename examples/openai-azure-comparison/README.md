# openai-azure-comparison (OpenAI vs Azure OpenAI Comparison)

You can run this example with:

```bash
npx promptfoo@latest init --example openai-azure-comparison
cd openai-azure-comparison
```

This example compares the speed, cost, and output of GPT-5.4 on OpenAI and Azure OpenAI. Both providers use the Responses API.

See the [guide](https://www.promptfoo.dev/docs/guides/azure-vs-openai/) for more details.

## Setup

Set the required environment variables:

```sh
export OPENAI_API_KEY=your-openai-key
export AZURE_API_KEY=your-azure-key
```

In `promptfooconfig.yaml`, set `apiHost` to your Azure resource host and replace `gpt-5.4` after `azure:responses:` with the name of your GPT-5.4 deployment.

## Run

```sh
npx promptfoo@latest eval --no-cache
```

## View

```sh
npx promptfoo@latest view
```
