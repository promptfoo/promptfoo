# provider-xiuai (XiuAI Multi-Protocol Provider)

This example compares models across [XiuAI](https://xiu.ai)'s three native endpoints using a single `XIUAI_API_KEY`:

- `xiuai:deepseek-v4.1-flash-uncensored` (OpenAI Chat Completions `/v1/chat/completions`)
- `xiuai:responses:gpt-6-luna` (OpenAI Responses `/v1/responses`)
- `xiuai:messages:claude-sonnet-5` (Anthropic Messages `/v1/messages`)

Use a Promptfoo build that includes the XiuAI provider. Run the example from `examples/provider-xiuai` and replace the model IDs with ones available to your key.

## Setup

1. Create an API key using the [XiuAI quickstart](https://docs.xiu.ai/en/router/quickstart/). For Claude, enable **Allow non-Claude Code clients** on the key.
2. Export your key:

   ```bash
   export XIUAI_API_KEY=your_api_key_here
   ```

3. Run the evaluation:

   ```bash
   promptfoo eval --no-cache
   ```

See the [XiuAI provider docs](../../site/docs/providers/xiuai.md) for environment variables, hosted uncensored models, and red-team configuration.
