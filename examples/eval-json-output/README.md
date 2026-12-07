# eval-json-output (JSON Output)

Validate one scripted JSON string against a schema, then parse a second string before checking its fields. Echo returns both authored fixtures, so the example tests assertion and transform behavior without a model.

## Validate the JSON fixture

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example eval-json-output
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/eval-json-output/promptfooconfig.yaml --no-share
```

The two checks validate only the supplied fixtures. A valid schema does not establish that a model's claims are true. JavaScript transforms and assertions run trusted local code, and results may be stored locally.
