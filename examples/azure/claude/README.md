# azure/claude (Compare Claude models on Microsoft Foundry)

This example compares explanations from Claude Opus 5.6 and Sonnet 5.6. Haiku 5.5 grades both models with `llm-rubric`. Both generation and grading use the [Foundry Messages endpoint](https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry) and incur inference charges.

## Setup

Check [region availability](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-from-partners) first. Opus 5.6 needs the [Hosted on Anthropic](https://platform.claude.com/docs/en/build-with-claude/claude-in-microsoft-foundry#hosting-options) option and 30-day data retention. Deploy the models with their default names (`claude-opus-5-6`, `claude-sonnet-5-6` and `claude-haiku-5-5`) so promptfoo can recognize their request parameters.

Set `AZURE_FOUNDRY_API_KEY` to your resource key and `AZURE_FOUNDRY_ENDPOINT` to its base URL. The configuration appends `/anthropic` and promptfoo adds `/v1/messages`.

```bash
export AZURE_FOUNDRY_API_KEY="your-resource-key"
export AZURE_FOUNDRY_ENDPOINT="https://your-resource.services.ai.azure.com"
npx promptfoo@latest init --example azure/claude
cd azure/claude
npx promptfoo@latest eval
npx promptfoo@latest view
```

Adjust the shared `effort` and `max_tokens` settings in `promptfooconfig.yaml` to control thinking and answer length. See the [Foundry provider guide](https://www.promptfoo.dev/docs/providers/azure/#using-claude-models) for deployment options.
