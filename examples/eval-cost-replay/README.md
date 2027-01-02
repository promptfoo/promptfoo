# eval-cost-replay (Replay a per-request budget)

Would changing your token rates change which support reports pass a $0.11 budget? Both plans below pass **two of four** reports. They fail on different workloads.

## Run the example

```bash
npx promptfoo@latest init --example eval-cost-replay
cd eval-cost-replay
npx promptfoo@latest eval --no-cache
```

The replay runs locally without API keys or model calls. The CLI normally exits with code 100 because four of the eight results intentionally fail.

## Read the results

Each fixture contains a synthetic report's input and output token counts and the queue selected in that report. Only the queue label is replayed. The `equals` assertion checks it against the expected queue. The `cost` assertion checks the **whole report**, including the tokens used to write it.

| Report           | Input / output tokens |  Plan A |  Plan B | Passes both checks                |
| ---------------- | --------------------: | ------: | ------: | --------------------------------- |
| Duplicate charge |        10,000 / 1,000 | $0.1200 | $0.1080 | B                                 |
| Account recovery |         2,000 / 2,300 | $0.1080 | $0.1224 | A                                 |
| Missing invoice  |           2,000 / 200 | $0.0240 | $0.0216 | Neither. The queue is wrong.      |
| Password reset   |          11,250 / 500 | $0.1100 | $0.0915 | Both. The threshold is inclusive. |

Plan B saves $2 per million input tokens and costs $8 more per million output tokens. It is cheaper when input exceeds **four times** output. Compare your mix of short answers and long reports before choosing a plan on aggregate pass rate alone.

## Try your own rates

Edit `inputRate` and `outputRate` in [promptfooconfig.yaml](./promptfooconfig.yaml). Both use USD per million tokens. Replace the synthetic rows with redacted decisions and measured usage. Keep the observed and expected labels separate.

The replay uses JavaScript numbers. With input and output rates of $8.30 and $33.25, Password reset costs exactly $0.11 on paper. Floating-point rounding puts the computed cost just above the threshold, so the assertion fails. Check the unrounded cost in the JSON export when testing decimal rates near a limit.

The example assumes flat, uncached token rates. It excludes retries, tool fees and tiered pricing. Replaying identical decisions isolates pricing and cannot measure how another model would answer. A cost assertion checks a completed response and cannot prevent spend.
