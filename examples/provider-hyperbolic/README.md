# provider-hyperbolic (Hyperbolic inference)

Set `HYPERBOLIC_API_KEY` to an `sk_live_` key from a [funded Hyperbolic account](https://www.hyperbolic.ai/docs/inference/overview). The rubric checks also need a configured grading provider.

```bash
npx promptfoo@latest init --example provider-hyperbolic
cd provider-hyperbolic
npx promptfoo@latest eval
```

## Examples

The default configuration tests GLM 5.3 Flash. Use the additional configurations to compare DeepSeek V4.1 Flash with GLM or to send image URLs to MiMo V2.6 Flash.

```bash
npx promptfoo@latest eval -c promptfooconfig.reasoning.yaml
npx promptfoo@latest eval -c promptfooconfig.multimodal.yaml
```

Image generation and text-to-speech are no longer hosted. The two legacy generation templates require a compatible custom API. Replace `apiBaseUrl` with an endpoint you trust and set `CUSTOM_MEDIA_API_KEY` to that service's credential.
