# config-external-provider-config (External Provider Config)

Load a provider from another YAML file. The default uses Echo and checks two
weather questions locally.

## Check the external provider fixture

The published `0.126.0` example predates the reviewed configuration in this checkout. Retrieve the released copy only for separate inspection; do not evaluate it as this version:

```bash
npx promptfoo@latest init --example config-external-provider-config
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-external-provider-config/promptfooconfig.yaml --no-share
```

`echo-provider.yaml` contains the provider ID; `promptfooconfig.yaml` references
it with `file://`.

To try a hosted provider, set `OPENAI_API_KEY` and run:

```bash
npm run local -- eval -c examples/config-external-provider-config/promptfooconfig.hosted.yaml --no-share
```

That config sends two questions to OpenAI GPT-6 Luna and asks for a weather
function proposal. It does not execute the function or call a grader. Retries
and reruns can add requests. The hosted config has no assertion that checks
whether the proposal was returned.
