# simple-cli (Simple Cli)

You can run this example with:

```bash
npx promptfoo@latest init --example simple-cli
cd simple-cli
```

## Usage

This example is pre-configured in `promptfooconfig.yaml`. That means you can just run:

```bash
promptfoo eval
```

Pass a model ID and an output file to override the provider and export results.

```bash
promptfoo eval --providers openai:gpt-5.4 --output output.json
```
