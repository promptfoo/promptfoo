# provider-cloudflare/ai (Cloudflare Workers AI)

Cloudflare Workers AI evaluation with OpenAI-compatible endpoints.

## Quick Start

You can run this example with:

```bash
npx promptfoo@latest init --example provider-cloudflare/ai
cd provider-cloudflare/ai
```

## Environment Variables

This example requires the following environment variables:

- `CLOUDFLARE_ACCOUNT_ID` - Your Cloudflare account ID (found in your Cloudflare dashboard)
- `CLOUDFLARE_API_KEY` - Your Cloudflare API key with Workers AI permissions

Set these in your environment:

```bash
export CLOUDFLARE_ACCOUNT_ID=your_account_id_here
export CLOUDFLARE_API_KEY=your_api_key_here
```

## Example Configurations

### Basic Usage (`chat_config.yaml`)

Compares two chat models.

- `cloudflare-ai:chat:@cf/openai/gpt-oss-120b` - OpenAI's production, general purpose, high reasoning model
- `cloudflare-ai:chat:@cf/meta/llama-4-scout-17b-16e-instruct` - Meta's Llama 4 Scout with native multimodal capabilities

### Advanced Configuration (`chat_advanced_configuration.yaml`)

Demonstrates OpenAI-compatible parameters with Cloudflare AI:

- Uses `@cf/mistralai/mistral-small-3.1-24b-instruct` (enhanced vision understanding and 128K context)
- Custom `max_tokens`, `temperature`, `seed` parameters
- Environment variable configuration patterns

### Embedding Configuration (`embedding_configuration.yaml`)

Shows embedding generation and similarity testing:

- Chat: `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (optimized 70B model with fp8 quantization)
- Embedding: `@cf/google/embeddinggemma-2` (text input, 768 dimensions by default)
- Similarity assertion testing with configurable thresholds

## Provider Types

Use `cloudflare-ai:chat:<model>` or `cloudflare-ai:embedding:<model>` with an ID from the [Workers AI model catalog](https://developers.cloudflare.com/workers-ai/models/). Rebuild stored embeddings and check your similarity thresholds when changing models.

## OpenAI Compatibility

All examples use Cloudflare's OpenAI-compatible endpoints, supporting standard parameters:

- `temperature` - Response randomness control
- `max_tokens` - Output length limits
- `top_p` - Nucleus sampling
- `frequency_penalty` - Repetition reduction
- `presence_penalty` - Topic diversity

## Local Development

For local testing with your development version:

```bash
npm run local -- eval -c examples/provider-cloudflare/ai/chat_config.yaml
```

## References

- [Cloudflare Workers AI Models](https://developers.cloudflare.com/workers-ai/models/) - Complete model catalog
- [Cloudflare Workers AI Documentation](https://developers.cloudflare.com/workers-ai/) - Platform overview
- [OpenAI Compatibility](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/) - API details
- [promptfoo Cloudflare AI Provider](../../../site/docs/providers/cloudflare-ai.md) - Provider documentation
