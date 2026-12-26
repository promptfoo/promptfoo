# eval-tool-order (Refund checks on saved tool traces)

Two runs can both return "Refund complete." Did the agent check the right order before issuing a single refund? Evaluate saved Agent VCR v1 traces with a JavaScript assertion. Promptfoo renders only the fixture name. The local provider then reads the JSON file so template syntax in tool arguments stays literal. No model, service, payment, or API key is needed.

## Run

If this example is in the Promptfoo example catalog, use `npx promptfoo@latest init --example eval-tool-order` and enter the generated directory. In a checkout, start in `examples/eval-tool-order`.

```sh
npm install --ignore-scripts
npm test
npx promptfoo@0.128.0 eval --no-cache --no-write
```

All three cases should pass. The extra read in `standard.json` and the repeated verification in `retry.json` are allowed. The third case checks that the literal order ID `{{ 'A' }}` in `literal-order.json` reaches the assertion unchanged and that the refund check rejects it as a mismatch for order A.

Swap the first and last calls in a local copy of `standard.json` and run the evaluation again. Expect one failure with a `requires` diagnostic. Restore the file afterward.

## Adapt the check

Each fixture is a synthetic list of dispatched calls, with a name and argument object per call. Replace `standard.json` and `retry.json` with sanitized traces. To add a fixture, register its name in `trace-provider.mjs` and add a test in `promptfooconfig.yaml`. If you change the expected order ID or amount in `check-refund.mjs`, update the negative control as well. The example enforces these rules together.

- A check on order A precedes a refund of 2,500 cents on that order.
- No refund occurs before the first check.
- At most one refund occurs. Reads can repeat.

The sequence check alone could overlook a duplicate refund. The call limit applies only to refunds. The unit tests cover missing, late, wrong-target, wrong-amount, duplicate, empty and malformed cases.

This check assumes complete traces and trusted ordering. The fixtures do not contain verification results or timing evidence. For parallel tools or failed checks, capture the successful response before relying on a permission decision. Keep customer data out of fixtures and eval output.

If your provider already exposes native Promptfoo trajectories, see [trajectory assertions](https://www.promptfoo.dev/docs/configuration/expected-outputs/deterministic/#trajectorytool-sequence). This example is for existing JSON files that lack provider spans.
