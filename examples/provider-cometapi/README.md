# provider-cometapi (CometAPI Provider)

Ask GPT-6.1 Terra for three capital cities through CometAPI and compare each answer with the expected city name. The checks run locally and require an exact match.

## Check the capital-city answers

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout:

```bash
npx promptfoo@latest init --example provider-cometapi
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set COMETAPI_KEY privately before evaluating.
npm run local -- eval -c examples/provider-cometapi/promptfooconfig.yaml --no-share
```

The three logical target evaluations go to CometAPI, which routes them to its upstream model service. There is no separate model grader. Use a dedicated process with unrelated OpenAI organization or project identifiers unset: generic OpenAI-compatible configuration may otherwise send ambient account headers to the gateway. Results can be stored locally, and reruns or retries may add paid requests.
