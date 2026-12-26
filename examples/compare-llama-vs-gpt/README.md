# compare-llama-vs-gpt (Compare Llama and GPT)

This example sends the same prompt to GPT-5.4 and GPT-5.4 mini on OpenAI and Llama 3 70B Instruct on Replicate. The OpenAI providers use Responses with reasoning disabled so the 128-token budget is available for the answer.

You can run this example with:

```bash
npx promptfoo@latest init --example compare-llama-vs-gpt
cd compare-llama-vs-gpt
```

## Usage

To get started, set your OPENAI_API_KEY and REPLICATE_API_TOKEN environment variables.

Edit the prompt in `prompts/chat_prompt.json` and the test cases in `promptfooconfig.yaml`.

Then run:

```bash
promptfoo eval
```

Afterwards, you can view the results by running `promptfoo view`
