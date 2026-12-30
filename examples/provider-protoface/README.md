# provider-protoface (Protoface)

Evaluate DeepSeek V4.1 Flash on support-ticket classification using Promptfoo's OpenAI-compatible provider. JSON-schema and JavaScript assertions check the response format and expected labels without calling a separate grading model.

## Usage

```bash
npx promptfoo@latest init --example provider-protoface
cd provider-protoface
```

Create an API key in the [Protoface dashboard](https://app.protoface.com/api-keys). Complete a credit top-up or paid plan payment to enable LLM access, then set `PROTOFACE_API_KEY` in your environment or load it from a local file with `--env-file`.

```bash
export PROTOFACE_API_KEY=your_api_key_here
npx promptfoo@latest eval
```

The example sets `reasoning_effort: none` and limits each response to 128 tokens. To evaluate thinking mode, change the effort and increase the token limit; reasoning tokens share the output budget. `showThinking: false` keeps reasoning text out of the assertions.

See the [provider guide](https://www.promptfoo.dev/docs/providers/protoface/) and [Protoface LLM quickstart](https://docs.protoface.com/guides/llm-inference) for API setup. Check the [model page](https://www.protoface.com/models/deepseek-deepseek-v4.1-flash-1214) for current pricing and model details.
