# redteam-mcp-auth (Red Team MCP Authentication)

The default and OAuth-named configurations now run one authored Echo canary each without contacting an MCP server or token endpoint. They do not test authentication. Do not send a client secret to historical demo URLs or load a generated suite until the destination and suite-loading controls have been verified.

## Run the authentication canary

`npx promptfoo@latest init --example redteam-mcp-auth` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-mcp-auth/promptfooconfig.yaml --no-share --no-cache --no-write
```

Use an approved, side-effect-free MCP fixture and verify both the MCP server origin and the token endpoint before providing any credentials. An explicit `tokenUrl` is a separate trusted destination; discovered endpoints have different same-origin and redirect controls. Review issuer, scopes, redirect behavior, egress restrictions, and whether the returned bearer token is sent only to the intended server. Do not put API keys in query parameters or assume environment variables prevent them from reaching a configured endpoint.

The provider may refresh a token before expiry and resend a request once after a 401. A retry can repeat a tool action, so use an idempotent fixture and inspect independent server logs. Generation, target, and grader services may receive different data; disabling result sharing does not stop those calls or clear local results. See the [MCP provider reference](https://www.promptfoo.dev/docs/providers/mcp/).
