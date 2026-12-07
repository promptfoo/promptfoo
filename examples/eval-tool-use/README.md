# eval-tool-use (Function and Tool Proposals)

Ask OpenAI GPT-6 Luna to propose a `get_weather` call for Boston, MA in fahrenheit. The check inspects the tool-call finish reason and validates the returned function name and typed arguments locally. No weather service, callback, or executor is configured, so a passing result does not mean weather was fetched.

## Evaluate the function proposal

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example eval-tool-use` selects five provider configurations and four tests, not this one-call fixture. Keep that released recipe separate. Provide the approved OpenAI credential, then run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/eval-tool-use/promptfooconfig.yaml --no-share --no-write
```

The default makes one nominal paid OpenAI target request and uses no model grader. OpenAI receives the prompt and function schema; local results can retain the proposed arguments and output. The separate Bedrock configuration is an inert Echo canary and makes no AWS request.
