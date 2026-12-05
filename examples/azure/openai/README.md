# azure/openai (Azure OpenAI)

This example uses the Azure OpenAI Responses API for text and image prompts. The text eval also checks similarity using a separate embedding deployment.

You can run this example with:

```bash
npx promptfoo@latest init --example azure/openai
cd azure/openai
```

## Environment Variables

This example requires the following environment variables:

- `AZURE_API_KEY` - Your Azure OpenAI API key
- `AZURE_OPENAI_API_KEY` - Alternative environment variable for your Azure OpenAI API key

You can set these in a `.env` file or directly in your environment.

## Prerequisites

1. An Azure account with access to Azure OpenAI Service
2. Responses-capable deployments for your chosen eval. The text example uses `gpt-5.1` and a `text-embedding-3-large` deployment. The vision example uses `gpt-5`.
3. Your Azure OpenAI endpoint URL

## Setup Instructions

1. Update the `apiHost` in the configuration files to your Azure OpenAI endpoint
2. Set `AZURE_API_KEY` in your environment
3. Replace the names after `azure:responses:` and `azure:embeddings:` with your Azure deployment names. Set `modelName` to the underlying model if you choose a different text or vision model.

## Available Examples

### Basic Text Generation

```bash
npx promptfoo@latest eval
# or
npx promptfoo@latest eval -c promptfooconfig.yaml
```

### Vision Models

```bash
npx promptfoo@latest eval -c promptfooconfig.vision.yaml
```

The vision eval loads a local image. You can set the `image_url` variable using any of these formats.

- **URL**: Direct link to an image on the web
- **Local file**: Using `file://` paths (automatically converted to base64)
- **Base64**: Pre-encoded image data URI

## Troubleshooting

If you get a 401 error:

- Ensure your `AZURE_API_KEY` is set correctly
- Verify your endpoint URL is correct (no https://)
- Check that your deployment supports the requested capabilities

## Additional Resources

- [Azure OpenAI Provider Documentation](https://promptfoo.dev/docs/providers/azure/)
- [Azure OpenAI Service Documentation](https://learn.microsoft.com/en-us/azure/ai-services/openai/)
- [Azure OpenAI Vision Documentation](https://learn.microsoft.com/en-us/azure/ai-services/openai/how-to/gpt-with-vision)
