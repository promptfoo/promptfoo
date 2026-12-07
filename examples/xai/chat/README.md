# xai/chat (xAI Grok Chat and Responses Examples)

The main configuration has two prompts, four active Grok targets, and one authored test row. It can make eight logical paid xAI target attempts; its local JavaScript assertion checks only that output length is at least 100 characters. That does not verify the arithmetic answer, reasoning quality, model suitability, or regional legal compliance. Check model availability and account region before selecting any target.

## Inspect the released copy

The following command retrieves the installed CLI version's example (falling back to `main`), which can differ from this checkout. Inspect the downloaded files separately before any evaluation:

```bash
npx promptfoo@latest init --example xai/chat
```

For the checkout, see [Run the checked-in version](../../README.md#run-the-checked-in-version).

Other files opt into image generation, hosted web or X search, and Responses tools. Review each file's request matrix and enabled tool actions before use. xAI receives prompt content; search queries or tool inputs may go to additional infrastructure, and image output can create media artifacts. Citations do not establish factual correctness or source trust. Start with one reviewed target and one synthetic case, add a correctness assertion, and disable sharing with `--no-share` if intended. Local storage and provider retention remain separate.
