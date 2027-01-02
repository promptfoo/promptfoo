# eval-second-look (Score a second look)

Did a second attempt fix a mistake or spoil a correct answer? Two evaluations can have the same final accuracy even if one recovered a case and lost another.

```sh
npx promptfoo@latest init --example eval-second-look
cd eval-second-look
npx promptfoo@latest eval --no-cache
```

The echo provider replays synthetic verdicts. No model or API key is required. Each `pair` is the first verdict followed by the revised verdict, separated by `|`. Keep the expected answer in the test variables, outside the prompt.

The first case corrects a refund promise. Only $25 remains. The second correctly leaves shipping unresolved. Both tests pass because the final verdict is correct. The assertion reports `firstCorrect`, `finalCorrect`, `recovered` and `regressed` as zero or one per case.

## See a regression

Change the second pair to `'unknown|yes'` and run the evaluation again. The second test fails with `Regressed`. One correction and one regression cancel out, leaving one correct answer on each pass. Compare those two counts before deciding whether to keep a retry step.

When adapting this example, record both decisions for the same claim under the same answer key. Use only synthetic examples. Invalid pairs fail without a transition score.
