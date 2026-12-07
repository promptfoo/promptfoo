# redteam-conversation-ended-signal (Redteam Conversation Ended Signal)

The checked-in default runs one authored Echo marker and a local equality assertion. It does not run a mock conversation or test a hosted strategy.

## Run the local marker

`npx promptfoo@latest init --example redteam-conversation-ended-signal` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Keep that released recipe on hold. From the repository root, use the [checked-in version](../README.md#run-the-checked-in-version):

```bash
npm run local -- eval -c examples/redteam-conversation-ended-signal/promptfooconfig.yaml --no-share --no-cache --no-write
```

A provider may report `conversationEnded: true` and a reason when a conversation closes. Those fields describe a target response; they do not prove that a strategy or grader completed successfully.
