# openai-chat-history (OpenAI Conversation History)

Send the same authored system message and earlier conversation, followed by three different questions, to OpenAI GPT-6 Luna. Each of the three paid target requests includes the configured history; this is not one persistent server-side conversation. The example has no assertions or judge calls.

## Evaluate conversation history

```bash
npx promptfoo@latest init --example openai-chat-history
cd openai-chat-history
```

Provide an approved `OPENAI_API_KEY` and verify model availability before running:

```bash
npx promptfoo@latest eval --no-share
```

This leaves local evaluation results available for `npx promptfoo@latest view`; add `--no-write` if you do not need that local record. `--no-cache` can force additional paid requests. Use synthetic history and check provider retention, logs, and exports before adding private conversation content.
