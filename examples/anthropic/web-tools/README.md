# anthropic/web-tools (Anthropic Web Tools)

Run four research prompts through Claude Sonnet 5 with Anthropic's server-side web search and web fetch tools available. The model decides whether to use a tool; a request to research a topic does not prove that a search or fetch occurred.

## Choose a hosted web tool

`npx promptfoo@latest init --example anthropic/web-tools` tries the installed version’s tag, then `main`; it does not copy this checkout. With the [source-checkout prerequisites](../../README.md) installed, run the checked-in configuration from the repository root.

```bash
export ANTHROPIC_API_KEY=your_anthropic_key
npm run local -- eval -c examples/anthropic/web-tools/promptfooconfig.yaml --no-cache --no-share
```

An uncached run makes four Anthropic target requests and normally up to four separate model-rubric grading requests. With only the documented Anthropic key and no override, the grader is Anthropic Claude Sonnet 5 and receives the response and criterion. Other ambient keys or an explicit grader can change that route. Tool calls and retries can add usage and charges. Promptfoo may retain results locally.

The config permits up to two searches and three fetches per Anthropic request, not per evaluation. The fetch tool limits domains and requests citations and a content-token limit; those settings do not guarantee that a page is trustworthy, that the model follows a research instruction, or that a citation supports the answer. Inspect tool-use evidence and cited pages separately.
