# provider-watsonx (IBM WatsonX Model Comparison)

This example compares IBM Granite, Meta Llama, and Mistral models available through IBM watsonx.ai.

You can run this example with:

```bash
npx promptfoo@latest init --example provider-watsonx
cd provider-watsonx
```

## Setup

Install the optional WatsonX SDKs alongside promptfoo in this example directory:

```sh
npm install promptfoo @ibm-cloud/watsonx-ai@^1.7.16 ibm-cloud-sdk-core@5.6.2
npm install --save-exact ibm-cloud-sdk-core@5.6.2
```

For Yarn, also add the root `resolutions` entry from the [WatsonX installation guide](https://www.promptfoo.dev/docs/providers/watsonx/#installation).

Set up authentication and project ID:

**IAM Authentication (Recommended)**

```sh
export WATSONX_AI_APIKEY=your-ibm-cloud-api-key
export WATSONX_AI_PROJECT_ID=your-project-id
```

**Bearer Token Authentication**

```sh
export WATSONX_AI_BEARER_TOKEN=your-bearer-token
export WATSONX_AI_PROJECT_ID=your-project-id
```

Follow the instructions in [watsonx.md](../../site/docs/providers/watsonx.md) to retrieve your credentials and project ID.

## Running the Example

```sh
npx promptfoo eval
```

Or with the local build:

```sh
npm run local -- eval --config examples/provider-watsonx/promptfooconfig.yaml
```

Afterwards, view the results:

```sh
npx promptfoo view
```

## Models

This example uses the chat API with Granite 4 H Small, Llama 3.3 70B and Mistral Small 3.1. Check the [regional model catalog](https://www.ibm.com/docs/en/watsonx/saas?topic=solutions-supported-foundation-models) before running the comparison.
