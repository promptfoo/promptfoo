# compare-chat-endpoints (Compare Chat Completions endpoints)

Test whether each model picks the cheapest train that meets a deadline. The two cases cover an exact arrival time and a trip with no eligible train. Promptfoo checks the final answer locally with `equals`.

## Run one endpoint

```sh
npx promptfoo@latest init --example compare-chat-endpoints
cd compare-chat-endpoints
```

To try Step 5, set `STEP_API_KEY` in your shell and run the command below. To try a different model, choose its filter and setup from the table.

```sh
npx promptfoo@latest eval --filter-providers step-5
```

| Model                                                                                | Filter            | Setup                                                                                       |
| ------------------------------------------------------------------------------------ | ----------------- | ------------------------------------------------------------------------------------------- |
| [Z.AI GLM-5.4](https://docs.z.ai/api-reference/llm/chat-completion)                  | `glm-5.4`         | Set `ZAI_API_KEY` for the pay-as-you-go API.                                                |
| [StepFun Step 5](https://platform.stepfun.ai/docs/en/guides/models/step-5)           | `step-5`          | Set `STEP_API_KEY` for the global endpoint.                                                 |
| [SubQ Savant 1.4](https://docs.subq.ai/endpoints/chat-completions-api/)              | `subq-savant-1.4` | Set `SUBQ_API_KEY`. Savant requires temperature 1 if specified.                             |
| [Recursive Flint 1.1](https://huggingface.co/RecursiveSI/flint-v1.1#getting-started) | `flint`           | Start the checkpoint's SGLang server locally. It serves the model as `flint` on port 30000. |

Run `npx promptfoo@latest eval` without a filter to send the prompts to all four endpoints. Each hosted service uses its own `apiKeyEnvar`. The local server runs without authentication. The `useDefaultApiKey: false` setting prevents Promptfoo from sending your OpenAI key to that server.

## Reasoning and token budgets

The hosted models accept `reasoning_effort` through `config.passthrough`. The example uses `low` for this short task. `showThinking: false` keeps separate reasoning content out of the graded answer. Reasoning still uses output tokens. The Savant and Flint configurations set explicit budgets, while `omitDefaults: true` lets GLM and Step use their server defaults.
