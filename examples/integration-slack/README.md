# integration-slack (Slack Human Response Provider)

Post one authored fictional greeting request to an authorized Slack channel and wait for a reply. The local assertion checks only that the reply is nonblank; no model or model grader is configured. Slack and channel members can see the prompt, and local results can retain the reply.

## Review the Slack recipient and permissions

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example integration-slack` also selects an OpenAI target and four tests. Do not use it as this one-post fixture. Review the [checkout setup](../README.md#run-the-checked-in-version), install the declared Slack SDK dependency, provide an approved bot token, and replace `C_YOUR_CHANNEL_ID` with an authorized channel before running:

```bash
npm run local -- eval -c examples/integration-slack/promptfooconfig.yaml --no-share --no-write
```

Grant the bot only the scopes needed for the selected channel and interaction. The run posts one prompt; do not include secrets or private workspace content.
