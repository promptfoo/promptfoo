# provider-opencode-sdk (OpenCode SDK Example)

This example uses Promptfoo's OpenCode SDK adapter. Current OpenCode CLI and server releases have a breaking V2 migration; an import path ending in `/v2` does not by itself prove that the adapter's installed SDK can communicate with the current server. The bundled live configuration is on hold until a matching CLI/server/SDK pair is tested.

Copy it for inspection:

```bash
npx promptfoo@latest init --example provider-opencode-sdk
cd provider-opencode-sdk
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Do not install a moving CLI with a shell-piped remote script or launch an agent against a real codebase merely to try the example. A reviewed run needs locally pinned compatible packages, a fresh synthetic workspace, explicit tool and network permissions, destination-specific credentials, and a small request budget. A working directory does not confine what an agent process can read or execute. OpenCode, its selected model provider, enabled tools, and local evaluation storage may receive or retain prompt and file content; disable sharing separately if Cloud sharing is not intended.

See the [OpenCode V2 migration guide](https://opencode.ai/docs/migrate-v1/) for the upstream protocol change. Do not treat candidate skill paths inferred from command text as verified native skill execution.
