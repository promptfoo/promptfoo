# claude-thinking (Check a final answer with Claude thinking enabled)

Ask Sonnet 5 to solve a balance-scale puzzle with adaptive thinking. Only the final numeral is checked; no separate model judge receives the answer or thinking summary.

## Run the thinking comparison

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example claude-thinking
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set ANTHROPIC_API_KEY before evaluating.
npm run local -- eval -c examples/claude-thinking/promptfooconfig.yaml --no-cache --no-share
```

The starter makes one Anthropic target request before retries. `display: summarized` requests a summary from Anthropic, while `showThinking: false` excludes it from the surfaced output. A summary is not a faithful record of hidden reasoning. Thinking still consumes tokens, and disabling Promptfoo's response cache does not disable vendor processing or local evaluation storage.

To compare Sonnet, Opus, and Bedrock Haiku on this same authored case, configure AWS credentials/model access as well and merge the additional providers:

```bash
npm run local -- eval -c examples/claude-thinking/promptfooconfig.yaml examples/claude-thinking/comparison.yaml --no-cache --no-share
```

That comparison has three logical target evaluations: two sent to Anthropic and one to AWS Bedrock. The local exact-match check can fail if a correct response includes explanatory text. The comparison does not grade the quality of hidden reasoning.
