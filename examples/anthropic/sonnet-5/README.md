# anthropic/sonnet-5 (Investigate a login failure with Sonnet 5)

Ask Sonnet 5 at high effort to investigate intermittent login failures reported after a load-balancer change. The rubric rewards testable hypotheses and fixes that follow from diagnostic findings; the supplied facts do not establish one root cause.

## Run the Sonnet 5 eval

The published `0.126.0` example predates the reviewed configuration in this checkout. Retrieve the released copy only for separate inspection; do not evaluate it as this version:

```bash
npx promptfoo@latest init --example anthropic/sonnet-5
```

After the [checkout setup](../../README.md#run-the-checked-in-version), set `ANTHROPIC_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/anthropic/sonnet-5/promptfooconfig.yaml --no-cache --no-share
```

An uncached run normally makes one Sonnet target request and one separate Haiku 4.5 grading request to Anthropic, before retries. `showThinking: false` keeps any returned thinking summary out of the surfaced answer and the rubric input; it does not mean Anthropic did not generate or process thinking. Thinking and the answer share the output-token budget. `--no-cache` avoids Promptfoo response-cache reuse; evaluation results can still be written locally.

To add the authored cache-aside coding task, merge the extra test file:

```bash
npm run local -- eval -c examples/anthropic/sonnet-5/promptfooconfig.yaml examples/anthropic/sonnet-5/coding.yaml --no-cache --no-share
```

That expanded run has two targets and up to two Haiku grades. A rubric can review the code text; it does not execute the function or establish production readiness.
