# provider-groq (Groq)

Compare two prompt formats across three Groq model configurations, including reasoning settings and a proposed `calculate` function tool.

## Evaluate the Groq matrix

```bash
npx promptfoo@latest init --example provider-groq
cd provider-groq
```

Set `GROQ_API_KEY`, then run:

```bash
npx promptfoo@latest eval --no-share
```

The matrix has 12 uncached target rows sent to Groq and no assertions or separate grader. The tool definition lets the model propose a call; this example does not implement a calculator or verify execution. Review the returned text, reasoning, and tool proposals manually. `--no-share` disables automatic Cloud sharing, but results may still be retained locally.
