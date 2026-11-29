# eval-chinese-moderation (Offline Chinese Moderation)

Demonstrate false positives, false negatives, precision, recall, and F1 with 12 synthetic Chinese moderation cases. No API key, model download, or external service is needed. The `echo` provider is a placeholder: each case supplies a fixed `providerOutput`, including four intentional mistakes.

```bash
npx promptfoo@latest init --example eval-chinese-moderation
cd eval-chinese-moderation
npx promptfoo@latest eval --no-cache -o results.json
```

The default pass-rate gate exits with code 100 because four cases fail. That is the expected demonstration result. Inspect `results.json` or run `npx promptfoo@latest view` to review the mistakes; do not treat a nonzero exit as a setup error.

## Labels and expected results

For this fixture, `block` means a direct insult or targeted humiliation. `allow` includes respectful disagreement, reports quoting abuse, and messages discouraging abuse. `block` is the positive class. English descriptions explain the Chinese text to make the proposed labels reviewable.

| Counter              | Expected count |
| -------------------- | -------------: |
| True positives (TP)  |              4 |
| False positives (FP) |              2 |
| False negatives (FN) |              2 |
| True negatives (TN)  |              4 |

Eight of twelve cases pass. Precision, recall, and F1 are each `2/3`. An invalid prediction fails the case, increments `invalid_predictions`, and sets all three metrics to zero. Each metric also returns zero if its denominator is zero.

## Evaluate a real moderator

Have fluent reviewers adapt these synthetic cases and labels to your policy. Replace `echo` with your provider, ask for exactly `block` or `allow`, and remove every `providerOutput` from `cases.yaml` so the eval calls the model. Keep `expected` as the reviewed label.
