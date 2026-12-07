# anthropic/memory-tool (Anthropic Memory Tool)

Ask Claude Sonnet 5 to request a memory-directory operation through Anthropic's native `memory_20250818` tool. One authored row makes one paid Anthropic target request and uses local substring assertions; it does not create a memory store, execute a handler, or make a judge call.

## Try the memory-tool request

```bash
npx promptfoo@latest init --example anthropic/memory-tool
cd anthropic/memory-tool
```

Before evaluating, provide an approved destination-specific `ANTHROPIC_API_KEY` and verify access to the configured model:

```bash
npx promptfoo@latest eval --no-share --no-write
```

Anthropic receives the task and tool definition. The assertions look for serialized text such as `tool_use` and `"command":"view"`; these text matches are weaker than validating a typed native event and do not prove that a memory operation occurred. Local caches, logs, and Anthropic retention are separate from the sharing and write flags.
