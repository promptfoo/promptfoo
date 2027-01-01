# eval-weight-sensitivity (Check how assertion weights affect a comparison)

Two prompts can keep the same ranking while different replies pass. This example uses the `echo` provider to replay two shipping updates for each of four orders. It needs no API keys.

## Run

```sh
npx promptfoo@latest init --example eval-weight-sensitivity
cd eval-weight-sensitivity
npx promptfoo@latest eval
```

## Read the results

The eval checks whether each reply includes the tracking code and the delivery day. With equal weights and a threshold of 0.5, either detail is enough to pass. All eight replies pass.

The [`afterAll` hook](./sensitivity.mjs) reuses the two named scores for each reply. It gives tracking 75% of the weight, then 25%. Delivery gets the rest. The threshold stays at 0.5. A score gap that rounds to zero at four decimal places counts as a tie. These comparisons leave the original eval results unchanged.

```text
Tracking 75% | A 0.7500 | B 0.5625 | A - B 0.1875 | leader A
Tracking 25% | A 0.7500 | B 0.6875 | A - B 0.0625 | leader A
A | passed 3/4 -> 3/4 | newly passing: 4 | newly failing: 3
B | passed 2/4 -> 3/4 | newly passing: 2, 4 | newly failing: 3
```

A leads under both policies, but its lead shrinks by two thirds. A also passes three tests under each policy. The count hides a swap. Reply A for order PK103 gives only the tracking code, while the one for PK104 gives only the delivery day. The numbers in the last two lines refer to tests in the YAML file, starting at 1.

## Adapt the example

Use two prompt columns, one result per column per test, and two named metrics on a 0–1 scale. Edit the metric names, the two tracking shares, and the threshold in the hook to match your use case. Keep the threshold aligned with `defaultTest.threshold`. The hook pairs rows by `testIdx` and rejects incomplete pairs, duplicates, execution errors, and missing scores. The comparison describes the observed tests only.
