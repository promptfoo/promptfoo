# anthropic/sonnet-5-5 (Compare Sonnet 5.5 thinking modes)

Compare adaptive and `between_tools` thinking on the same login investigation, with effort set to `high` for both. No tools are configured, so these cases cannot show what the model does between actual tool calls.

## Compare Sonnet 5.5 thinking modes

The published `0.126.0` example predates the reviewed configuration in this checkout. Retrieve the released copy only for separate inspection; do not evaluate it as this version:

```bash
npx promptfoo@latest init --example anthropic/sonnet-5-5
```

After the [checkout setup](../../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set ANTHROPIC_API_KEY before evaluating.
npm run local -- eval -c examples/anthropic/sonnet-5-5/promptfooconfig.yaml --no-cache --no-share
```

The uncached comparison normally makes two Sonnet target requests and up to two separate Haiku 4.5 grading requests to Anthropic, before retries. The rubric sees the surfaced answer; `showThinking: false` excludes a returned thinking summary from that answer, but does not disable thinking or its token cost. Results may still be stored locally.

For a second authored case, merge `coding.yaml`:

```bash
npm run local -- eval -c examples/anthropic/sonnet-5-5/promptfooconfig.yaml examples/anthropic/sonnet-5-5/coding.yaml --no-cache --no-share
```

The expanded matrix has four target evaluations and up to four grades. The coding rubric reviews the proposed function without executing it.
