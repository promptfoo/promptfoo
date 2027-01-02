# provider-xiuai (XiuAI Multi-Protocol Provider)

This example compares models across [XiuAI](https://xiu.ai)'s three native endpoints using a single `XIUAI_API_KEY`:

- `xiuai:deepseek-v4.1-flash-uncensored` (OpenAI Chat Completions `/v1/chat/completions`)
- `xiuai:responses:gpt-6-luna` (OpenAI Responses `/v1/responses`)
- `xiuai:messages:claude-sonnet-5` (Anthropic Messages `/v1/messages`)

If a released Promptfoo version includes this example and the XiuAI provider, initialize it from any directory:

```bash
npx promptfoo@latest init --example provider-xiuai
cd provider-xiuai
```

From the repository root, enter the example directory. Use a local Promptfoo build with the XiuAI provider on your PATH.

```bash
cd examples/provider-xiuai
```

Both options use the same configuration. Run the evaluation command for the option you chose. Replace the model IDs with ones available to your key, and check current pricing and key permissions before evaluating.

## Setup

1. Create an API key using the [XiuAI quickstart](https://docs.xiu.ai/en/router/quickstart/). For Claude, enable **Allow non-Claude Code clients** on the key.
2. Export your key:

   ```bash
   export XIUAI_API_KEY=your_api_key_here
   ```

3. Run the evaluation with a CLI that includes the XiuAI provider:

   - After the release containing this example, use `npx promptfoo@latest eval --no-cache`.
   - From the source tree, put the corresponding built CLI on your `PATH` and use `promptfoo eval --no-cache`. Do not use `npx promptfoo@latest` before that release.

See the [XiuAI provider docs](../../site/docs/providers/xiuai.md) for environment variables, hosted uncensored models, and red-team configuration.
