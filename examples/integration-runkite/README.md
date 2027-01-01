# integration-runkite (Runkite managed agents)

Use Promptfoo’s [MCP provider](https://www.promptfoo.dev/docs/providers/mcp/) to test a self-hosted Runkite agent. The echo worker returns `Echo: ` followed by the message. It needs no model key or business tools.

## Prepare the agent

Use Runkite 0.10.0 or newer with the [quickstart echo graph](https://github.com/getrunkite/runkite/blob/main/docs/quickstart.md#2-create-a-simple-agent) named `echo_agent` and a running Python LangGraph worker. Ask the operator for a caller key scoped to `agents:echo_agent:run`. Load it into `RUNKITE_API_KEY` through your secret manager.

Use the final HTTPS endpoint of your deployment, or `http://127.0.0.1:2026/mcp` for local development. For multiple replicas, check [MCP session affinity](https://github.com/getrunkite/runkite/blob/main/docs/mcp-server.md).

## Run the example

```sh
npx promptfoo@latest init --example integration-runkite
cd integration-runkite
export RUNKITE_MCP_URL=https://your-plane.example/mcp
export RUNKITE_AGENT_ID=echo_agent
npx promptfoo@latest eval --no-cache --no-share -o results.json
```

Expect two passes. The second case checks quotes, backslashes and Unicode. The response transform accepts a single text block and treats MCP tool failures as provider errors, even when the text looks correct.

To test another read-only agent, change `RUNKITE_AGENT_ID`, obtain the corresponding run grant and replace the echo assertions. Use synthetic inputs because Promptfoo and Runkite can both retain results.

## Operations and retries

Each prompt render generates a new `run_id`, including CLI repeats. Retrying the same rendered payload keeps its ID. Runkite can reattach to a retained run only in the original tenant and run store. Switching tenants or stores, pruning a run or starting a fresh eval can dispatch new work.

A worker may finish after a timeout or disconnect. Look for `args.run_id` in the rendered JSON in `prompt.raw`, or `response.metadata.toolArgs.run_id` on success. An evaluator timeout (`evaluateOptions.timeoutMs` or `PROMPTFOO_EVAL_TIMEOUT_MS`) can leave only the prompt function source in the export. A crash can prevent export entirely.

If you cannot recover the ID or verify the tenant and store, ask the operator to check the original run before retrying. For write-capable agents or restart-safe recovery, [save a durable receipt before dispatch](https://github.com/getrunkite/runkite/tree/main/examples/promptfoo).
