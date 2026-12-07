# openai-codex-sdk/skill-comparison (Codex Review Skill Comparison)

This configuration compares two authored review fixtures in separate working directories. Each Codex target receives the same request and JSON output schema; a local JavaScript assertion compares reported issue IDs with the authored answer key, and `max-score` compares the resulting scores.

## Status

The configuration does not assert `skill-used`. Codex command text that references a skill path cannot prove that a skill was read, dispatched as a native tool, or applied to the answer. The comparison measures output against its authored answer key; it does not verify skill execution. Do not interpret an empty or absent event list as proof that no skill was used.

Copy the fixture for inspection:

```bash
npx promptfoo@latest init --example openai-codex-sdk/skill-comparison
cd openai-codex-sdk/skill-comparison
```

`init` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. The command above retrieves the installed CLI version's copy (with a `main` fallback), not this checkout. Do not evaluate or score the released copy as the comparison described here. See [Run the checked-in version](../../README.md#run-the-checked-in-version).

The configured `read-only` sandbox mode and working directory do not establish isolation from host-readable files, credentials, or network access. Run this live agent comparison only in an independently isolated disposable environment after reviewing and authorizing Codex's command execution and model access. Install the repository's reviewed dependencies, including a compatible `@openai/codex-sdk`, using a [supported Node.js version](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support). Set a dedicated `OPENAI_API_KEY` or `CODEX_API_KEY` securely and set `CODEX_HOME_OVERRIDE` to an absolute path for a private disposable Codex home. Verify the resolved fixture working directories. Authorize the two fixtures across two tasks (four Codex target cases, with possible internal model/tool calls), then run the checked-in config from the repository root:

```bash
npm run local -- eval -c examples/openai-codex-sdk/skill-comparison/promptfooconfig.yaml --no-share --no-cache --no-write
```

Codex and its selected model may receive the request and accessible fixture content; Codex can retain its own logs and artifacts. The flags disable Promptfoo sharing, caching, and writes to the eval database for this run. The local JavaScript, cost, and latency scores contribute to `max-score`; there is no skill-routing score. Schema validation checks form, while recall and precision require a correct answer key. Identical settings reduce some variation but do not make a score difference solely attributable to skill text or guarantee a repeatable ranking.
