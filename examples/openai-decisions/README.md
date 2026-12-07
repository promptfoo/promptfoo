# openai-decisions (OpenAI Decisions API)

Send two fictional CI logs to OpenAI's Decisions API. Each target request asks three questions about category, infrastructure likelihood, and impact. The returned probabilities and scores are model judgments, not verified causes.

## Setup

These examples use `gpt-6-luna`. See [OpenAI's Decisions guide](https://developers.openai.com/api/docs/guides/decisions) for current model availability. `npx promptfoo@latest init --example openai-decisions` tries the installed version’s tag, then `main`; it does not copy this checkout. Set `OPENAI_API_KEY` and run the checked-in configuration from the repository root after installing its reviewed dependencies:

```sh
npm run local -- eval -c examples/openai-decisions/promptfooconfig.yaml --no-cache --no-share
```

Promptfoo loads `.env` from the current working directory automatically; use `--env-file` only for another path.

## Inspect the results

The two cases describe a TypeScript compilation error and a CI runner failure. Each asks three independent questions about the same log:

- `category` chooses `compile`, `test`, or `infrastructure`.
- `infrastructure_failure` returns the probability that the runner or its dependencies caused the failure.
- `impact` returns an expected score over three ordered levels, from `0` for routine to `2` for blocked.

The assertions check the expected category, a high or low infrastructure probability, and the score range. Probabilities can vary across runs. A score can fall between levels; it is not a selected integer level.

Inspect the local evaluation results for `success`, `score`, `error`, and `response.output`. Provider output is a JSON string: use `JSON.parse(output).answers` in assertions. Answers preserve question order and names. A refused question has `type: refusal` and no probability or score, so these assertions fail when their required answers are refused.

## Grade and classify outputs

`promptfooconfig.grading.yaml` uses the `echo` provider to return two fixed support replies. Decisions grades them with `llm-rubric` predicates, an ordered score rubric normalized to 0–1, and a `classifier` assertion.

```sh
npm run local -- eval -c examples/openai-decisions/promptfooconfig.grading.yaml --no-cache --no-share
```

The two Echo rows make no target API request, but their five assertions normally make five independent Decisions grading requests to OpenAI. Promptfoo can retain replies, criteria, and results locally. Only `OPENAI_API_KEY` is required. A refusal fails grading, including negated assertions. Grading reasons explain the score calculation; the API does not generate a rationale. The example thresholds are starting points to tune on your own data.

See the [provider documentation](https://www.promptfoo.dev/docs/providers/openai-decisions/).
