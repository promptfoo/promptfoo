# config-conditional-assertions (Select Assertions by Input)

Use a JavaScript test generator to choose assertions from trusted test input before the eval runs. Enum requests receive a JSON-schema assertion; SQL requests receive SQL and LIMIT checks. An unknown request kind throws instead of silently producing an ungraded case.

## Run the example

```sh
npx promptfoo@latest init --example config-conditional-assertions
cd config-conditional-assertions
npx promptfoo@latest eval --no-cache -o results.json
```

The echo provider makes this example deterministic and needs no API key. Expect two passes, two intentional assertion failures, zero execution errors, and exit code 100. Inspect each result's assertion list to confirm enum cases never run the SQL checks and SQL cases never run the enum schema.

To evaluate a model, replace `echo` with your provider and change the prompt to `{{request}}`. Populate or load cases in `tests.cjs`, keeping the expected `kind` in trusted test data. Do not let the model's output choose which checks run.

All emitted assertions are ordinary built-in assertions, so they are retained in saved results. This selects assertions during test loading; it does not skip individual assertions dynamically during grading. Assertions in `defaultTest` still apply to every test unless explicitly disabled. The SQL regex is a small output-format check, not a security boundary or a proof of query behavior.
