# simple-cli (Simple Cli)

Run two translation prompt formats against four test cases with OpenAI's configured chat model. The config has eight target rows and no assertions.

## Run the hosted evaluation

```bash
npx promptfoo@latest init --example simple-cli
cd simple-cli
```

Set `OPENAI_API_KEY`, then run:

```bash
npx promptfoo@latest eval --no-share
```

To override the prompt and provider and write a separate JSON result file:

```bash
printf '%s\n' 'Translate {{body}} into {{language}}.' > prompt.local.txt
npx promptfoo@latest eval --prompts prompt.local.txt --providers openai:chat:gpt-5.4-mini --output results.local.json --no-share
```

OpenAI receives the rendered prompts. The output flag creates a local file; `--no-share` does not disable local result or cache persistence.
