# openai-agents-api/comparison (Compare three agent runtimes on one receipt)

Every provider receives the same prompt and receipt bytes. The receipt contains a synthetic ID, two charges, and one refund. Each provider requests `gpt-6-astra` with low reasoning effort. The shared `ReceiptAnswer` assertion compares the parsed JSON with `{"receipt_id":"PF-7Q2K","net_cents":3316}`.

| Runtime               | How it obtains the receipt                                                                                                                     | Additional assertion                                                                                                               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Hosted Agents API     | Opens an inline file in an OpenAI-hosted sandbox with network access disabled.                                                                 | A native `command_execution` span records the working directory `/workspace`.                                                      |
| TypeScript Agents SDK | Calls a local function that reads a single fixed file.                                                                                         | A `read_receipt` tool call included the argument `filename: receipt.txt`.                                                          |
| Codex app-server      | Calls the same reader through a local stdio MCP server. The thread starts with an empty environment list to disable local filesystem commands. | A `read_receipt` tool span was recorded and every receipt call in `response.metadata.codexAppServer.items` completed successfully. |

The answer check remains independent of the action checks. A recorded tool invocation can still fail. The SDK and app-server share a file reader, while the hosted runtime chooses a sandbox command. Each runtime supplies its own system instructions. This comparison tests their integration with Promptfoo.

The SDK exports spans over OTLP. The HTTP receiver can show observed spans while collection is still incomplete, so the Codex zero-error check uses the app-server's completed turn items. The MCP spans are available in **Traces** for inspection.

In a live run on commit `204cf8f2`, all three answers passed. The hosted trace lacked its command span, and the app-server trace marked the successful MCP read as an error because the protocol returned `error: null`. Only the SDK passed every check. With native hosted trace import and the MCP status fix, all three passed. The hosted command was `cat receipt.txt` in `/workspace`, and the app-server MCP span ended with OpenTelemetry status `OK`.

## Run

To test unreleased changes, use the Promptfoo checkout that contains them. The local CLI runs the provider code from that checkout. Put a Codex CLI with GPT-6 Astra support on your PATH. Set `OPENAI_API_KEY` for a project with Agents API and Responses API permissions. Your OpenAI organization must enable native trace export for the hosted action check. See the [Codex app-server prerequisites](https://www.promptfoo.dev/docs/providers/openai-codex-app-server/) and [OpenAI trace export permissions](https://developers.openai.com/api/docs/guides/agents-api/tracing#export-session-traces).

Run these commands from the repository root.

```sh
nvm use
npm ci
npm run local -- eval -c examples/openai-agents-api/promptfooconfig.compare.mjs --no-cache -o receipt-results.json
```

The example keeps Codex settings in `receipt-comparison-codex` inside the Promptfoo configuration directory (by default `~/.promptfoo`). This directory stays available for `--resume` and `--retry-errors`. The app-server keeps its API key in memory for the lifetime of the process.

On a proxy-only network, the hosted and SDK rows can pass while Codex reports a DNS or connection error. The app-server starts with a minimal process environment. Add the proxy address and CA certificate path it needs to its existing `cli_env` alongside `CODEX_HOME`. Use a proxy URL without embedded credentials because provider configuration is included in eval exports. [Codex app-server configuration](https://www.promptfoo.dev/docs/providers/openai-codex-app-server/#configuration)

If you downloaded the example separately, run these commands in its `openai-agents-api` directory:

```sh
npm install promptfoo @openai/agents@^0.14.1 @modelcontextprotocol/sdk@^1.32.1 zod@^4
npx promptfoo eval -c promptfooconfig.compare.mjs --no-cache -o receipt-results.json
```

Open the result details in your local Promptfoo UI to inspect each row's assertions and trace tree. You can also read the individual grades from the export:

```sh
jq '.results.results[] | {runtime: .provider.label, answer: .response.output,
  checks: [.gradingResult.componentResults[]? | {type: .assertion.type, pass, reason}]}' receipt-results.json
```

The hosted config opts into recording tool arguments so they can be inspected for this synthetic receipt. That setting can expose command contents. Runs create billable model requests, and the hosted sandbox can incur additional charges.

## Test a Codex tool instruction

In `examples/openai-agents-api/`, copy `promptfooconfig.compare.mjs` to `promptfooconfig.explicit.mjs` so both configs use the same receipt and MCP server. In the copy's `prompts` entry, replace `using read_receipt if available` with `using read_receipt({"filename":"receipt.txt"}) if available`. Keep the remaining prompt, tool schema and assertions unchanged.

Run each wording once from the repository root. Each export should contain one `Codex app-server` row with three assertions.

```sh
for variant in compare explicit; do
  npm run local -- eval -c "examples/openai-agents-api/promptfooconfig.$variant.mjs" \
    --filter-pattern '^App-server receipt MCP tool$' --no-cache -o "codex-$variant.json"
done
```

In each result's **Metadata** tab, inspect the first `mcpToolCall` in `codexAppServer.items` and any later retry. Compare its `arguments` and `status` with the `mcp receipt/read_receipt` span in **Traces**. In one pair of runs, the original wording produced `{}` and a failed call before a successful retry. With the explicit filename, the first call succeeded. Both returned `3316`. Use repeated paired runs to estimate how often either wording succeeds on the first call.
