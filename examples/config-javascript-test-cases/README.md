# config-javascript-test-cases (Generate cases with TypeScript)

Load two static cases from `staticTests.ts` and ten cases from five configured calls to `dynamicTests.ts`. The dynamic function filters an in-memory translation fixture by dataset, difficulty, language, and result limit; it does not query a database. Both files execute as trusted local code.

## Load authored JavaScript cases

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example config-javascript-test-cases
```

After the [checkout setup](../README.md#run-the-checked-in-version), use the supported Node version, set `OPENAI_API_KEY` privately and run from the repository root:

```bash
npm run local -- eval -c examples/config-javascript-test-cases/promptfooconfig.yaml --no-share
```

The config sends 12 translation prompts to OpenAI before retries or cache hits. Its local substring assertions can reject a valid alternative translation; no separate model judge is configured.
