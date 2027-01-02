# eval-second-look (Score a second look)

A second attempt can fix one mistake and introduce another without changing accuracy. The echo provider replays two synthetic verdicts per claim. No model or API key is required.

```sh
npx promptfoo@latest init --example eval-second-look
cd eval-second-look
npx promptfoo@latest eval --no-cache -o results.json
node -p "require('./results.json').results.prompts[0].metrics.namedScores"
```

In `promptfooconfig.yaml`, each `pair` contains the first and final verdicts separated by `|`. Both use the same answer key, `expected`, which stays out of the prompt. Use `yes`, `no` or `unknown` for all three values. An invalid pair or answer key fails the test without contributing to the named scores.

For valid inputs, the score is 1 if the final verdict is correct and 0 otherwise. Both tests pass. The refund answer changes from `yes` to `no` because only $25 remains. The shipping answer stays `unknown`.

The last command prints the totals across cases. You should see `firstCorrect: 1`, `finalCorrect: 2`, `recovered: 1` and `regressed: 0`.

## See a regression

Change the shipping pair to `'unknown|yes'` and rerun the last two commands. The evaluation exits with a failure. The shipping result in `results.json` says `Regressed`. All four totals are now 1. Each attempt got one answer right, but on different claims.
