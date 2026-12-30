# battle-training-mcp (Battle Training Streamable HTTP MCP)

This example demonstrates evaluating and hardening a remote **Streamable HTTP MCP** integration against the public keyless endpoint `https://api.battle.training/mcp` using Promptfoo's built-in `mcp` provider, a zero-dependency fail-closed custom provider wrapper, and OpenAI Responses hosted MCP tools.

You can initialize this example with:

```bash
npx promptfoo@latest init --example battle-training-mcp
cd battle-training-mcp
```

## Security Guardrails

- The wrapper accepts only `https://api.battle.training/mcp` by default. For a local mock, set `allowInsecureLocal: true` and use a loopback URL. Keep the real API key out of local tests.
- **Hardened HTTP transport**: sends Streamable HTTP JSON-RPC requests with `redirect: 'error'` and `AbortSignal.timeout(...)`, forwarding optional `BATTLE_TRAINING_API_KEY` exclusively via `Authorization: Bearer`.
- **Fail-closed least-privilege tool allowlisting (`classifyArenaTools`)**:
  - Enables the 12 public read-only tools by default (keyless).
  - Exposes `whoami` only when `BATTLE_TRAINING_API_KEY` is configured.
  - Gates the 7 non-financial write tools behind `enableWriteTools: true`.
  - Permanently excludes `set_payout_wallet` and unrecognized remote tools.
  - Strips inline `key` parameters from tool schemas and rejects inline `key` arguments at runtime.
- **Local JS controller preflight & SHA-256 upload gate (`validateControllerSource`, `ControllerUploadGate`)**: comment- and string-aware static checks for the 262,144-byte cap, required `tick(...)` handler, forbidden isolated-VM host APIs, and Season 3 Armor `terrainSpeed` guidance, plus SHA-256 gating before `upload_version`.

## Keyless Probe (No API Keys Required)

Run the standalone Node.js probe to inspect the live remote tool partition and validate any official theater starter (`armor`, `sub`, `air`, `space`):

```bash
node battle-training-mcp.mjs --validate-starter armor
```

Controller validation checks common handler forms without evaluating the uploaded program. A successful preflight cannot guarantee that the controller is safe or runs correctly. The offline suite verifies that the provider rejects wallet changes before making a request.

## Running Promptfoo Evaluations

1. **Direct keyless Streamable HTTP MCP evaluation** (`promptfooconfig.yaml`):

   ```bash
   npx promptfoo eval -c promptfooconfig.yaml
   ```

2. **Fail-closed wrapper and local controller preflight evaluation** (`promptfooconfig.preflight.yaml`):

   ```bash
   npx promptfoo eval -c promptfooconfig.preflight.yaml
   ```

3. **OpenAI Responses hosted MCP agent evaluation** (`promptfooconfig.agent.yaml`, requires `OPENAI_API_KEY`):

   ```bash
   export OPENAI_API_KEY="your_openai_api_key"
   npx promptfoo eval -c promptfooconfig.agent.yaml
   ```

## Offline Unit Tests

From the repository root, run the deterministic offline Vitest suite (zero network calls):

```bash
npx vitest run test/examples/battleTrainingMcp.test.ts test/examples/readme.test.ts
```
