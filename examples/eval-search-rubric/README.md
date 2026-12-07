# eval-search-rubric (Search Rubric)

Compare answers to eight time-sensitive questions across five search-capable targets. Each answer is sent separately to a search-capable grading provider, which returns a verdict against the supplied rubric. A passing verdict is a model judgment; it does not prove that a search actually ran or that the answer is current or correct.

## Run the search rubric

```bash
npx promptfoo@latest init --example eval-search-rubric
cd eval-search-rubric
```

For an opt-in trial using Perplexity for both the target and the independent grading request:

```bash
export PERPLEXITY_API_KEY=your_perplexity_key
npx promptfoo@latest eval --filter-first-n 1 --filter-providers '^perplexity:sonar-pro$' --grader perplexity:sonar-pro --no-share
```

That selects one target row and one grading attempt before retries. Perplexity receives the question, then the answer and rubric for grading; search infrastructure may receive queries. The full config has 40 target rows across Anthropic, OpenAI, Google, xAI, and Perplexity, plus up to 40 attempts by the selected grader. Set credentials only for the services you intend to use. Target search tools and the search grader are separate settings; without an explicit grader, credential precedence can change the grading recipient.

Review the dated CEO, stock-price, and market-cap rubrics before relying on them. A configured threshold requires both a passing grader verdict and a score at least as high as the threshold; it cannot make stale reference claims accurate. Search availability, tool parameters, latency, and billing depend on the selected service. `--no-share` stops Cloud sharing, while local results, caches, and provider retention remain separate.
