# provider-cometapi (CometAPI Provider)

This example shows how to use CometAPI to access various language models through a unified OpenAI-compatible interface.

You can run this example with:

```bash
npx promptfoo@latest init --example provider-cometapi
cd provider-cometapi
```

## Setup

1. Get your API key from [CometAPI](https://api.cometapi.com/console/token)

2. Set your API key:

   ```bash
   export COMETAPI_KEY=your_api_key_here
   ```

3. Run the evaluation:
   ```bash
   npx promptfoo@latest eval
   ```

## What this example does

The example sends geography questions to `cometapi:responses:gpt-6-luna`. To use another model, check the [catalog](https://api.cometapi.com/api/models) for its ID and endpoint. Use `cometapi:chat:<model>` for Chat Completions.
