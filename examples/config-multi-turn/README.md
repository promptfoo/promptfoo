# config-multi-turn (Reconstruct conversation history)

Build JSON chat messages from `_conversation` for seven authored turns across three `conversationId` groups. A local scripted provider returns the same reply each time, so you can inspect how earlier user inputs and assistant outputs enter later prompts without sending them to a model. The config has no assertions.

## Review conversation state and permissions

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example config-multi-turn
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-multi-turn/promptfooconfig.yaml --no-share
```

Each `_conversation` entry contains the prior rendered `prompt`, its final `input`, the provider's `output`, and optional metadata. `prompt.json` uses the Nunjucks `dump` filter to encode message content as JSON. The grouping key routes history within the evaluation; it is not authentication or proof that an external service isolates sessions. Treat target outputs and externally supplied cases as untrusted, and verify literal handling before connecting a hosted model.
