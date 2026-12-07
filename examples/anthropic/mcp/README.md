# anthropic/mcp (Anthropic Messages and MCP tools)

Release retrieval is on hold: `npx promptfoo@latest init --example anthropic/mcp` fetches the installed CLI version’s Git tag, then falls back to `main`; it does not copy this checkout. The reviewed 0.126.0 release downloads a live Anthropic/DeepWiki MCP configuration instead of this checkout’s canary. Do not initialize or evaluate that released copy until those acquisition and execution conditions have been reviewed.

## Check the MCP fixture

This example is on hold as a live integration. The previous configuration connected Claude to a public DeepWiki MCP server; tool discovery and calls could disclose queries or model-selected arguments to that server, while prompts and tool results went to Anthropic. An MCP-enabled run can make multiple billable model requests.

Do not run a copied configuration with credentials until you have reviewed the exact model, MCP destination, allowed tools, arguments, and retention. A local stdio MCP server runs code on your machine and may inherit the parent environment; a filesystem path or tool allowlist does not sandbox it or make it read-only. Pin and inspect dependencies before installation, use a disposable workspace without secrets, and approve only the tools needed for your test.

For an authorized integration, consult the [Anthropic MCP provider documentation](https://www.promptfoo.dev/docs/providers/anthropic/#model-context-protocol-mcp). Cache controls do not disable eval-result storage or Cloud sharing; use `--no-share` for a reviewed eval that must not be uploaded automatically.

The checked-in default is one Echo equality check. It does not start MCP, contact Anthropic, or execute a tool. After installing the repository’s reviewed dependencies, [run the checked-in version](../../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/anthropic/mcp/promptfooconfig.yaml --no-share --no-cache --no-write
```
