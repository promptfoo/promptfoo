# provider-truefoundry (TrueFoundry Examples)

This directory contains example configurations for using [TrueFoundry's AI Gateway](https://www.truefoundry.com/ai-gateway) (LLM, MCP, and Agent Gateway) with promptfoo.

## Prerequisites

1. **TrueFoundry API Key**: Obtain your API key from the [TrueFoundry Console](https://www.truefoundry.com/)

2. **Set Environment Variable**:

   ```bash
   export TRUEFOUNDRY_API_KEY=your_api_key_here
   ```

## Quick Start

To quickly set up this example:

```bash
npx promptfoo@latest init --example provider-truefoundry
cd provider-truefoundry
```

## Examples

### 1. Basic Configuration (`promptfooconfig.yaml`)

A simple example demonstrating basic TrueFoundry usage with multiple models:

- GPT-6.1 Terra via OpenAI
- Claude Sonnet 5 via Anthropic
- Custom metadata and logging configuration

**Run the example:**

```bash
npx promptfoo eval -c promptfooconfig.yaml
```

**View results:**

```bash
npx promptfoo view
```

### 2. MCP Servers (`promptfooconfig-mcp.yaml`)

An advanced example showcasing TrueFoundry's MCP (Model Context Protocol) server integration:

- Web search capabilities
- Code execution tools
- Multi-step reasoning with tool use
- Custom iteration limits

**Run the example:**

```bash
npx promptfoo eval -c promptfooconfig-mcp.yaml
```

## Configuration Options

### Basic Options

```yaml
providers:
  - id: truefoundry:openai-main/gpt-6.1-terra
    config:
      reasoning_effort: none
      temperature: 0.7
      max_completion_tokens: 500
```

**Note**: The model identifier format is `provider-account/model-name`. The `provider-account` is the name of your provider integration in TrueFoundry (e.g., `openai-main`, `anthropic-main`).

### Metadata and Logging

```yaml
config:
  metadata:
    user_id: 'your-user-id'
    environment: 'development'
    custom_key: 'custom_value'
  loggingConfig:
    enabled: true
```

### MCP Servers

```yaml
config:
  mcp_servers:
    - integration_fqn: 'common-tools'
      enable_all_tools: false
      tools:
        - name: 'web_search'
        - name: 'code_executor'
  iteration_limit: 20
```

## Supported Models

TrueFoundry provides access to models from multiple providers. Use the format `provider-account/model-name`:

### OpenAI

```yaml
- truefoundry:openai-main/gpt-6.1-terra
- truefoundry:openai-main/gpt-6-luna
```

### Anthropic

```yaml
- truefoundry:anthropic-main/claude-opus-5
- truefoundry:anthropic-main/claude-sonnet-5
- truefoundry:anthropic-main/claude-haiku-4-5
```

### Google Gemini

```yaml
- truefoundry:vertex-ai-main/gemini-3.8-flash
- truefoundry:vertex-ai-main/gemini-3.5-flash-lite
```

### Other Providers

```yaml
- truefoundry:groq-main/openai/gpt-oss-120b
- truefoundry:mistral-main/mistral-large-latest
```

## Embeddings

Set `task: embedding` explicitly and use the provider for embedding-based assertions such as `similar`:

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: truefoundry:openai-main/text-embedding-3-large
        config:
          task: embedding
          metadata:
            user_id: 'embedding-user'
          loggingConfig:
            enabled: true
```

### Cohere Embeddings

For Cohere, select the embedding task and pass the required `input_type` through `passthrough`:

```yaml
defaultTest:
  options:
    provider:
      embedding:
        id: truefoundry:cohere-main/embed-english-v3.0
        config:
          task: embedding
          passthrough:
            input_type: search_query # Or search_document, classification, clustering
```

## Observability

When `loggingConfig.enabled` is set to `true`, all requests are logged in the TrueFoundry dashboard where you can:

- Monitor request/response logs
- Track performance metrics
- Analyze costs
- Debug issues
- Filter by custom metadata

## Resources

- [TrueFoundry Documentation](https://docs.truefoundry.com/docs/ai-gateway)
- [TrueFoundry Provider Documentation](/docs/providers/truefoundry/)
- [Promptfoo Documentation](https://www.promptfoo.dev/docs/)

## Support

For TrueFoundry-specific questions:

- Visit [docs.truefoundry.com](https://docs.truefoundry.com/)
- Contact TrueFoundry support

For promptfoo-related questions:

- Visit [promptfoo.dev](https://www.promptfoo.dev/)
- Join the [Discord community](https://discord.gg/gHPS9jjfbs)
