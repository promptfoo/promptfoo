# compare-gpt-vs-claude-vs-gemini (GPT, Claude, and Gemini Comparison)

Compare three configured provider routes on three authored riddles. The config can make nine paid target requests and up to six model-rubric judge calls before retries or caching. The judge is not explicitly selected, so choose and authorize its recipient before running. The five-second latency check and local length score are sample criteria, not a cost or general-quality benchmark.

## Run the three-provider comparison

```bash
npx promptfoo@latest init --example compare-gpt-vs-claude-vs-gemini
cd compare-gpt-vs-claude-vs-gemini
```

Verify the current availability of each configured OpenAI, Anthropic, and Google model ID and provide only its destination-specific credential. Each target receives the riddle; the judge can receive the response and rubric. After selecting a bounded trial, use `--no-share` and decide separately whether to save local results or cache responses. Three riddles do not establish a universal model ranking.
