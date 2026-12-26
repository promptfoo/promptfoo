# integration-runkite (Runkite managed agents)

Use Promptfoo's built-in [MCP provider](https://www.promptfoo.dev/docs/providers/mcp/) to evaluate an agent already running in [Runkite](https://getrunkite.com/). Runkite dispatches the agent to a configured runner and retains the managed run. Promptfoo sends test cases and evaluates the returned text.

This example uses a provider-free echo graph to check the connection before you spend model tokens or call business tools. It adds no custom provider, Runkite dependency or model runtime to Promptfoo.

## Prepare the agent

Use Runkite **0.10.0 or newer** with an agent named `echo_agent` and a running Python LangGraph worker. The [Runkite quickstart](https://github.com/getrunkite/runkite/blob/main/docs/quickstart.md#2-create-a-simple-agent) defines the echo graph used here. It returns `Echo: ` followed by the incoming message and requires no model key.

Have the Runkite operator issue a dedicated caller key for that agent with only `agents:echo_agent:run`. This permission admits MCP discovery and invocation; it grants no general REST reads, cancellation or Admin access. See [Runkite's MCP permission contract](https://github.com/getrunkite/runkite/blob/main/docs/mcp-server.md).

Runkite remains a separate, self-hosted service. Use its final HTTPS `/mcp` endpoint for a remote deployment. A local development plane can use `http://127.0.0.1:2026/mcp`. Multi-replica MCP deployments need the session affinity described in the same Runkite guide.

## Run the example

Create the example directory:

```sh
npx promptfoo@latest init --example integration-runkite
cd integration-runkite
```

Load the caller key into `RUNKITE_API_KEY` through your existing environment or secret mechanism, then configure the destination and agent:

```sh
export RUNKITE_MCP_URL=https://your-plane.example/mcp
export RUNKITE_AGENT_ID=echo_agent
npx promptfoo eval --no-cache -o results.json
```

Both cases should pass with the echo graph. The second case checks that quoted text, backslashes and Unicode survive JSON tool-call formatting. To evaluate your own read-only agent, change `RUNKITE_AGENT_ID`, obtain its corresponding run grant, and replace the echo assertions with criteria appropriate for its answers.

The response transform extracts the MCP text block and turns MCP tool errors into provider errors. A failed or interrupted Runkite run is therefore not graded as a successful answer.

## Operations and retries

`prompt.mjs` generates one `run_id` for each rendered invocation, including intentional CLI repeats. Retries of that same rendered MCP payload retain the ID. Runkite can reattach to the same run while it is retained, instead of dispatching another assignment. A new CLI eval generates new IDs and requests new work.

Retained retry protection belongs to the original Runkite run store and tenant, not the ID alone. Keep retries on the original deployment, or verify that the destination uses the same retained run store and tenant. Reusing an ID against a different run store or tenant can dispatch new work. If you cannot verify that context, inspect the original run before invoking again.

A timeout or disconnect can leave the worker running. If `prompt.raw` contains the rendered JSON payload, read `args.run_id` from it. Successful MCP responses also expose `response.metadata.toolArgs.run_id`.

If the evaluator deadline (`evaluateOptions.timeoutMs` or `PROMPTFOO_EVAL_TIMEOUT_MS`) expires, even an exported result can contain the prompt function's source in `prompt.raw` and omit the generated ID. A crash before export can also lose the ID. If you cannot recover it, ask the operator to check the original deployment and tenant before submitting more work. A fresh eval could duplicate the original request.

This example does not save a durable receipt before dispatch. Deleting or pruning a run ends server-side retry protection. For write-capable agents or restart-safe recovery, use an application-owned receipt and the [Runkite recovery contract](https://github.com/getrunkite/runkite/tree/main/examples/promptfoo).

Promptfoo and Runkite retain their own result data and access policies. Use synthetic, read-only inputs for this connection check. It qualifies ordinary MCP eval delivery, not every model, automated red-team strategy or external tool side effect.
