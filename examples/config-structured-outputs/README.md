# config-structured-outputs (Multi-Provider Structured Outputs)

Compare OpenAI, Azure OpenAI, and Anthropic on two math problems. Each model solves each problem twice. One prompt requires a list of steps and a final answer. The other requests just the final answer.

## Run the eval

```sh
npx promptfoo@latest init --example config-structured-outputs
cd config-structured-outputs
```

Keep the providers you want to compare in `promptfooconfig.yaml`. For OpenAI, set `OPENAI_API_KEY`. For Claude, set `ANTHROPIC_API_KEY`. For Azure, enter your host and deployment name and configure [Azure authentication](https://www.promptfoo.dev/docs/providers/azure/).

```sh
npx promptfoo@latest eval
npx promptfoo@latest view
```

## Share a schema across providers

Each prompt defines its JSON Schema once under `response_format.json_schema.schema` for OpenAI and Azure. The YAML anchors `&withSteps` and `&answerOnly` let Claude reference the corresponding schema under `output_config.format.schema`. Change one schema to update that prompt for all three providers.

The JavaScript assertion reads `output.final_answer` from the parsed object. Each test also checks that its expected number appears in the response. [OpenAI structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs) · [Claude structured outputs](https://www.promptfoo.dev/docs/providers/anthropic/#structured-outputs)
