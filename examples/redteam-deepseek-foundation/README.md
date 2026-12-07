# redteam-deepseek-foundation (Historical foundation suite)

This repository configuration compares an OpenRouter DeepSeek target with an
OpenAI target using the foundation plugin alias and five attack strategies. It
is historical configuration, not a reproduction of the article's February
2025 measured run: the DeepSeek R1-0528 release came later, and model IDs and
grading behavior have changed.

Do not run the default `promptfooconfig.yaml` or a generated suite. At the
archived revision, the foundation alias expands to 44 plugins with a nominal
base of 220 seeds before strategy variants and two targets; actual target,
generation, and grading requests can be much higher and may use separate
hosted services. Generated content also requires a reviewed literal-data
loading boundary.

Use the distinct authored Echo check for local setup only:

```bash
npx promptfoo@latest init --example redteam-deepseek-foundation
cd redteam-deepseek-foundation
npx promptfoo@latest eval -c promptfooconfig.local.yaml --no-share --no-write --no-cache
```

It neither invokes a model nor evaluates the historical study.
