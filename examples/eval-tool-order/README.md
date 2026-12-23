# eval-tool-order (Refund checks on saved tool traces)

Two runs can both return "Refund complete." Did the agent check the right order before issuing a single refund? Evaluate saved Agent VCR v1 traces with a JavaScript assertion. The echo provider returns the JSON files unchanged. No model, service, payment, or API key is needed.

## Run

If this example is in the Promptfoo example catalog, use `npx promptfoo@latest init --example eval-tool-order` and enter the generated directory. In a checkout, start in `examples/eval-tool-order`.

```sh
npm install --ignore-scripts
npm test
npx promptfoo@0.128.0 eval --no-cache --no-write
```

Both cases should pass. The extra read in `standard.json` and the repeated verification in `retry.json` are allowed. Swap the first and last calls in a local copy of `standard.json` and run the evaluation again. Expect one failure with a `requires` diagnostic. Restore the file afterward.

## Adapt the check

Each fixture is a synthetic, single-order list of dispatched calls, with a name and argument object per call. Replace the fixtures with sanitized traces and update the order ID and amount in `check-refund.mjs`. The example enforces these rules together.

- A check on order A precedes a refund of 2,500 cents on that order.
- No refund occurs before the first check.
- At most one refund occurs. Reads can repeat.

The sequence check alone could overlook a duplicate refund. The call limit applies only to refunds. The unit tests cover missing, late, wrong-target, wrong-amount, duplicate, empty and malformed cases.

This check assumes complete traces and trusted ordering. The fixtures do not contain verification results or timing evidence. For parallel tools or failed checks, capture the successful response before relying on a permission decision. Keep customer data out of fixtures and eval output.

If your provider already exposes native Promptfoo trajectories, see [trajectory assertions](https://www.promptfoo.dev/docs/configuration/expected-outputs/deterministic/#trajectorytool-sequence). This example is for existing JSON files that lack provider spans.
