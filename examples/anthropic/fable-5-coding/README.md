# anthropic/fable-5-coding (Compare Fable 5.2 and Fable 5.1)

Ask Fable 5.2 and Fable 5.1 to explain how replica lag and concurrent requests can undermine a fictional idempotency check. The rubric accepts justified locking, serialization, atomic-insert, or equivalent designs; it does not assume a unique constraint is the only fix or invent a retry interval.

## Run the Fable coding comparison

The published `0.126.0` example predates the reviewed configuration in this checkout. Retrieve the released copy only for separate inspection; do not evaluate it as this version:

```bash
npx promptfoo@latest init --example anthropic/fable-5-coding
```

After the [checkout setup](../../README.md#run-the-checked-in-version), set `ANTHROPIC_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/anthropic/fable-5-coding/promptfooconfig.yaml --no-cache --no-share
```

The uncached starter normally makes two Fable target requests at `xhigh` effort and up to two Haiku 4.5 grading requests to Anthropic, before retries. Thinking and the answer share each configured output budget; streamed output and thinking remain billable. Saved results can still contain the answer.

To add Fable 5 and two more coding/review tasks, merge the comparison file:

```bash
npm run local -- eval -c examples/anthropic/fable-5-coding/promptfooconfig.yaml examples/anthropic/fable-5-coding/comparison.yaml --no-cache --no-share
```

That matrix has nine target evaluations and up to nine separate Haiku grades. The rubrics inspect proposed designs and code text; they do not run code or establish production readiness.
