# openai-mcp (OpenAI Responses with hosted MCP tools)

Ask OpenAI to read the structure of the public Promptfoo wiki through DeepWiki's hosted MCP server. The config allows only `read_wiki_structure`; a local assertion requires a fresh, completed typed `mcp_call` for that tool. Ordinary model text cannot satisfy the assertion.

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example openai-mcp
```

After the [checkout setup](../README.md#run-the-checked-in-version), set `OPENAI_API_KEY` privately and run one authored case from the repository root:

```bash
npm run local -- eval -c examples/openai-mcp/promptfooconfig.yaml --no-cache --no-share --no-write
```

An uncached run normally makes one paid OpenAI Responses request before retries. OpenAI receives the prompt and MCP configuration, contacts DeepWiki, and can receive the tool's arguments and output. Promptfoo receives the response, including successful tool content in `raw.output`; that content can appear in saved evaluations, exports, and shared results. The flags above disable Promptfoo's response cache, Cloud sharing, and evaluation database write for this run. They do not control vendor logging or retention. `store: false` disables Responses object storage; other OpenAI data policies still apply.

## Observe approval without granting it

```bash
npm run local -- eval -c examples/openai-mcp/promptfooconfig.approval.yaml --no-cache --no-share --no-write
```

This authored case requests approval for the same allowed DeepWiki tool and checks for a typed `mcp_approval_request` with no completed call. It never sends an approval response. The request can still cause OpenAI to connect to the server and discover its tools.

## Authenticated server: explicit opt-in

`promptfooconfig.authenticated.yaml` uses Stripe's hosted MCP endpoint and allows only documentation search. Use a restricted **test-mode** credential, review Stripe's current MCP and key permissions, and export it in the shell before opting in:

```bash
: "${STRIPE_RESTRICTED_TEST_KEY:?Export a restricted Stripe test credential first}"
npm run local -- eval -c examples/openai-mcp/promptfooconfig.authenticated.yaml --no-cache --no-share --no-write
```

The bearer credential is embedded in the Responses tool definition: **OpenAI receives it**, and Stripe may receive it when OpenAI connects to the server. Tool arguments and server output can travel through both services and return to Promptfoo. Resolved configuration, debug output, exports, or separately saved files can expose credentials; the flags are not a general secret-management boundary. Approval is required and this case does not approve the search. No payment creation or other mutating tool is allowed.

See [OpenAI's remote MCP guide](https://developers.openai.com/api/docs/guides/tools-connectors-mcp) and [DeepWiki MCP documentation](https://docs.devin.ai/work-with-devin/deepwiki-mcp).
