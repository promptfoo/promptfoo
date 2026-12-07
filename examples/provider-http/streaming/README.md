# provider-http/streaming (HTTP streaming example)

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not run `npx promptfoo@latest init --example provider-http/streaming` or evaluate that released copy until those acquisition and execution conditions have been reviewed.

## Live streaming execution hold

The live first-party streaming recipe is on hold. Its historical configuration sent prompts and an OpenAI bearer credential to the Responses API, but its SSE transform silently ignored malformed and error events and could accept an incomplete stream as successful text. The named GPT-5 Nano model is scheduled to shut down on December 11, 2026.

Before using a live endpoint, independently review its credential handling, transport, response processing, and data destinations. Keep unreviewed workflows on hold.
