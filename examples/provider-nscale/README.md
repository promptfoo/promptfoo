# provider-nscale (Nscale Serverless Inference)

You can run this example with:

```bash
npx promptfoo@latest init --example provider-nscale
cd provider-nscale
```

## Prerequisites

### Authentication Setup

1. Sign up for an account at [Nscale](https://nscale.com/)
2. Navigate to your account settings
3. Go to "Service Tokens" section
4. Generate a service token and set it as an environment variable:

```bash
export NSCALE_SERVICE_TOKEN="your-service-token-here"
```

Alternatively, you can add it to your `.env` file:

```env
NSCALE_SERVICE_TOKEN=your-service-token-here
```

## Example Configuration

The default configuration evaluates `Qwen/Qwen3.8-27B` on reasoning and creative tasks. Configure a grader for the rubric assertions.

```bash
npx promptfoo@latest eval
```

The [public serverless catalog](https://docs.nscale.com/docs/ai-services/models) lists chat models. Use the optional `image-promptfooconfig.yaml` only if your deployment supports image generation. Select IDs available to your account and verify current pricing.

## Learn More

- [Nscale Provider Documentation](https://promptfoo.dev/docs/providers/nscale)
- [Nscale API Reference](https://docs.nscale.com/)
- [Nscale Serverless Inference](https://www.nscale.com/product/serverless)
