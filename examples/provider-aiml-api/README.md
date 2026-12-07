# provider-aiml-api (AI/ML API)

Ask three models for jokes about two topics through [AI/ML API](https://aimlapi.com). The configured routes are DeepSeek V4 Pro, GPT-5.6 Luna, and Claude Sonnet 5. An uncached run normally makes six target requests and six separate GPT-5.6 Luna rubric-grading requests through AI/ML API. Keyword checks run locally; the rubric's judgment of humor is subjective.

## Configure AI/ML API access

`npx promptfoo@latest init --example provider-aiml-api` tries the installed version’s tag, then `main`; it does not copy this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root. Set `AIML_API_KEY` in your environment first.

```bash
npm run local -- eval -c examples/provider-aiml-api/promptfooconfig.yaml --no-cache --no-share
```

AI/ML API receives the prompts and grading inputs and may route them to its upstream services. Review those destinations and your local results before using private content.
