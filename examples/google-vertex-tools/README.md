# google-vertex-tools (Compare a function proposal with a local callback)

Ask Vertex Gemini to propose a weather lookup, then optionally run a separate addition example that executes trusted local code. The weather config checks the function name and location; it does not retrieve weather or invoke a callback.

## Configure the Vertex tool eval

The release retrieved by `init` may lack the revised configuration or helper described here. Retrieve it only for separate inspection; do not evaluate that copy as this checkout:

```bash
npx promptfoo@latest init --example google-vertex-tools
```

Configure a Google Cloud project, Vertex model access, Application Default Credentials, and `GOOGLE_CLOUD_PROJECT` or `VERTEX_PROJECT_ID`. Ensure the optional `google-auth-library` dependency is installed with Promptfoo.

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/google-vertex-tools/promptfooconfig.yaml --no-cache --no-share
```

The default sends one target request to Google Cloud and uses a local assertion. To run the pure addition callback:

```bash
npm run local -- eval -c examples/google-vertex-tools/promptfooconfig-callback.mjs --no-cache --no-share
```

That case makes one Vertex target request, then executes `addNumbers` on your machine and checks the returned `11`. The model controls proposed arguments; the callback validates them before use. Callbacks are unsandboxed and may run again on retries or cached-response replay, so use read-only or idempotent code and review side effects before substituting a real tool. Debug logs, traces, local results, and exports may contain arguments or output. No embedding or separate model judge is configured.
