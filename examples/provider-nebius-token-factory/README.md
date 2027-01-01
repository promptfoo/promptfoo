# provider-nebius-token-factory (Nebius Token Factory)

Check whether a Nebius Token Factory model returns a function named `fibonacci` in Python and TypeScript. The checks inspect function signatures without running generated code.

## Setup

1. Create an API key by following the [Token Factory quickstart](https://docs.tokenfactory.nebius.com/quickstart).
2. Export the key:

   ```bash
   export NEBIUS_API_KEY=your_api_key_here
   ```

3. Copy and run the example:

   ```bash
   npx promptfoo@latest init --example provider-nebius-token-factory
   cd provider-nebius-token-factory
   npx promptfoo@latest eval
   ```

The config uses `openai:chat:openai/gpt-oss-120b` with `apiBaseUrl` set to `https://api.tokenfactory.nebius.com/v1`. The config reads the key from `NEBIUS_API_KEY` and suppresses the OpenAI organization header. Replace the model ID with another current chat model from the [Token Factory catalog](https://tokenfactory.nebius.com/api/public/models_info) if needed.

See the [Nebius provider guide](https://www.promptfoo.dev/docs/providers/nebius/) for the Chat Completions setup.
