# google-aistudio-tools (Gemini function proposals and hosted tools)

Ask Gemini to propose a weather function, execute code on Google, or inspect a specified URL. These are three distinct paths: the weather function has no callback, while code execution and URL retrieval are Google-hosted tools.

## Choose a Gemini tool configuration

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example google-aistudio-tools
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set GOOGLE_API_KEY before evaluating.
npm run local -- eval -c examples/google-aistudio-tools/promptfooconfig.yaml --no-share
```

The default has one logical case and normally makes one potentially paid Google request on an uncached run, before retries. It checks the proposed function name and location locally. It does not look up weather or dispatch a function.

```bash
npm run local -- eval -c examples/google-aistudio-tools/promptfooconfig.codeexecution.yaml --no-share
npm run local -- eval -c examples/google-aistudio-tools/promptfooconfig.urlcontext.yaml --no-share
```

Each optional config has one logical target case, normally one potentially paid request on an uncached run before retries, and no model judge. The code case checks typed executable-code and successful execution-result parts, rather than accepting an answer that merely says `437`. Google receives the prompt and generated code. The URL case checks reported retrieval-success metadata, which may be absent if retrieval is unavailable; Google receives the URL and can contact its publisher. Tool output and metadata can be saved in local results or exports.

`promptfooconfig.search.yaml` is an inert Echo notice. Google Search grounding is disabled pending review of the separate [Gemini Developer API Grounding with Google Search terms](https://aistudio.google.com/docs/terms). Disabling Promptfoo's response cache does not remove evaluation analysis, local persistence, or other terms restrictions.

See the [generateContent REST reference](https://ai.google.dev/api/generate-content) for the function, code-execution, and URL-context result fields used here.
