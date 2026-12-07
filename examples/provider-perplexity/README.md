# provider-perplexity (Perplexity Search Responses)

The bundled configuration compares three Perplexity Sonar targets with a separate OpenAI GPT-5-mini target across two topics. That is eight logical paid target attempts before retries or cache hits, with no assertion that checks the factual accuracy of the answers. GPT-5-mini is scheduled for shutdown on December 11, 2026; verify lifecycle before using the historical comparison.

## Configure search and comparison targets

```bash
npx promptfoo@latest init --example provider-perplexity
cd provider-perplexity
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Use a separately reviewed one-row, one-Sonar configuration for a bounded trial, and disable sharing with `--no-share` when appropriate. Perplexity receives the question and may use search infrastructure; the OpenAI comparison is a separate recipient and requires separate credentials. Search-domain and recency filters narrow requested retrieval behavior, but they do not prove source trust, citation correctness, completeness, or current availability. Check cited passages against the source before relying on the result. Local evaluation storage and any provider retention are separate from Cloud sharing.
