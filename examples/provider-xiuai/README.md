# provider-xiuai (XiuAI Multi-Protocol Provider)

This example compares models across [XiuAI](https://xiu.ai)'s three native endpoints using a single `XIUAI_API_KEY`:

- `xiuai:deepseek-v4.1-flash-uncensored` (OpenAI Chat Completions `/v1/chat/completions`)
- `xiuai:responses:gpt-6-luna` (OpenAI Responses `/v1/responses`)
- `xiuai:messages:claude-sonnet-5` (Anthropic Messages `/v1/messages`)

You can initialize this example with:

```bash
npx promptfoo@latest init --example provider-xiuai
cd provider-xiuai
```

## Setup

1. Create an API key in the [XiuAI console](https://router.xiu.ai/console).
2. Export your key:

   ```bash
   export XIUAI_API_KEY=your_api_key_here
   ```

3. Run the evaluation:

   ```bash
   npx promptfoo@latest eval --no-cache
   ```

See the [XiuAI provider docs](https://www.promptfoo.dev/docs/providers/xiuai) for environment variables, hosted uncensored models, and red-team configuration.
