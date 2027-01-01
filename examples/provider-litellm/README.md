# provider-litellm (LiteLLM Provider)

Download the example for the latest release.

```bash
npx promptfoo@latest init --example provider-litellm
cd provider-litellm
```

If you are testing a source checkout, use its `examples/provider-litellm` directory instead. The downloaded files can differ from the ones on your branch.

## What is LiteLLM?

LiteLLM provides a unified interface to 400+ LLMs. Instead of managing different APIs and authentication methods for each provider, you can use a single interface to access models from OpenAI, Anthropic, Google, and many more.

## Quick Start

1. **Set the API keys for the full example**:

   The checked-in evaluation calls all three chat routes and uses OpenAI embeddings for similarity assertions, so running it unchanged requires all three keys:

   ```bash
   export OPENAI_API_KEY=your-openai-key
   export ANTHROPIC_API_KEY=your-anthropic-key
   export GOOGLE_AI_API_KEY=your-google-key
   ```

   The proxy can start with any one of these keys. To evaluate a subset, leave the shared YAML settings in place and filter the chat providers in step 4. For example, run `npx promptfoo@latest eval --filter-providers claude-sonnet-5` to use only Claude for chat.

   Keep `OPENAI_API_KEY` for the default embedding route even if you omit GPT chat. To run without OpenAI, configure an embedding provider you can access in both configs, or remove the `similar` assertion and its `defaultTest.options.provider.embedding` setting.

2. **Install the LiteLLM proxy with Python 3.10–3.14**:

   ```bash
   python -m venv .venv
   source .venv/bin/activate # Windows: .venv\Scripts\activate
   python -m pip install --upgrade 'litellm[proxy]>=1.101.0,<2'
   ```

3. **Start the LiteLLM proxy**:

   Generate a random key starting with `sk-` in a password manager. Paste that same key at both Bash prompts below. The first sets the proxy key. The second sets the client key. Keep the upstream keys in the proxy terminal.

   ```bash
   read -rs -p "Proxy key: " LITELLM_MASTER_KEY
   echo
   export LITELLM_MASTER_KEY

   # Use Bash even when the downloaded script lacks execute permission
   bash ./start-proxy.sh

   # Or manually:
   litellm --config litellm_config.yaml --host 127.0.0.1 --port 4000
   ```

4. **Run the evaluation** in a second terminal in the example directory. Use the key from step 3.

   ```bash
   read -rs -p "Proxy key: " LITELLM_API_KEY
   echo
   export LITELLM_API_KEY
   npx promptfoo@latest eval
   ```

## Features

- **Unified Interface**: Access OpenAI, Anthropic, Google, and 400+ other models through one API
- **Chat Models**: GPT-6 Luna, Claude Sonnet 5, Gemini 3.8 Flash
- **Embedding Models**: Support for similarity assertions via embedding models
- **Simple Configuration**: One provider syntax for all models
- **Cost Tracking**: LiteLLM proxy can track usage across providers
- **Load Balancing**: Distribute requests across multiple instances

## How It Works

The LiteLLM provider in promptfoo connects to a LiteLLM proxy server (default port 4000). The proxy handles:

- Authentication and routing to various providers
- Standardizing request/response formats
- Error handling and retries
- Optional features like caching and rate limiting

## Configuration Files

- `promptfooconfig.yaml` - Main evaluation configuration
- `litellm_config.yaml` - LiteLLM proxy server configuration
- `start-proxy.sh` - Helper script to start the proxy

The proxy keeps client-facing `model_name` aliases separate from backend routes. For Google AI Studio, the [LiteLLM Gemini backend](https://docs.litellm.ai/docs/providers/gemini) uses `gemini/gemini-3.8-flash`; promptfoo continues to select `litellm:gemini-3.8-flash`. API keys in the proxy YAML use LiteLLM's `os.environ/VARIABLE_NAME` syntax.

## Example Configuration

The [example config](./promptfooconfig.yaml) runs two prompts against each of three chat models. It checks the translation with `text-embedding-3-large` and counts the lines in the haiku.

All four routes use `LITELLM_API_BASE` and share the `&proxy` settings so they reach the same proxy without sending your OpenAI organization ID.

## Troubleshooting

### Common Errors

- **"Connection refused 127.0.0.1:4000"**: The LiteLLM proxy server is not running. Start it first with `bash ./start-proxy.sh`
- **"API key not found"**: Set the appropriate environment variables before starting the proxy
- **"Model not found"**: Ensure the model is included when starting the proxy server

### Verify Setup

1. **Check proxy is running**:

   ```bash
   curl http://127.0.0.1:4000/health/liveliness
   ```

2. **Check the client key in the evaluation terminal**:
   ```bash
   test -n "$LITELLM_API_KEY" && echo 'LiteLLM client key is set'
   ```

## Advanced Usage

### Custom Server URL

If your LiteLLM proxy runs on a different host or port, update the example's shared URL in `promptfooconfig.yaml` so both chat and embedding requests reach it:

```yaml
env:
  LITELLM_API_BASE: https://your-litellm-server.com
```

### Using Config File

For more complex setups, use the config file:

```bash
litellm --config litellm_config.yaml --host 127.0.0.1 --port 4000
```

## Learn More

- [LiteLLM Documentation](https://docs.litellm.ai/docs/)
- [Promptfoo LiteLLM Provider Docs](/docs/providers/litellm)
- [LiteLLM Proxy Setup](https://docs.litellm.ai/docs/proxy/quick_start)
