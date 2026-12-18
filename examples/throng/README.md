# Evaluate a Throng plan

Install [mise](https://mise.jdx.dev/) and run Ollama locally with `qwen3.5:9b` available. From this example directory, select a trusted npm repository with tests and run:

```sh
PROMPTFOO_THRONG_ROOT=/absolute/path/to/project npx promptfoo eval --no-cache
```

This downloads and runs Throng 0.5.20 through mise. Review the [provider's data handling](../../site/docs/providers/throng.md) before running. The assertion checks for a manifest citation. Inspect the returned plan to check that the test command matches your checkout.
