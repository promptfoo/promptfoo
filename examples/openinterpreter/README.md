# openinterpreter (Open Interpreter coding-agent fixture)

This example asks the Rust Open Interpreter app-server to read a synthetic README in the [`workspace`](workspace/) fixture and return its project codename. The assertion checks the answer only; it does not verify that writes were blocked or establish OS isolation. The configured model backend can receive the prompt, selected file contents, and tool context.

## Install and verify the interpreter

Install a reviewed, pinned Rust Open Interpreter release using the publisher's instructions; inspect the installer before executing it, rather than piping a remote script into a shell. Then run:

```bash
npx promptfoo@latest init --example openinterpreter
cd openinterpreter
interpreter --version
# Configure the selected backend credential privately.
npx promptfoo@latest eval -c promptfooconfig.yaml --no-share
```

Promptfoo requests `sandbox_mode: read-only`, an isolated home, ephemeral threads, declined approvals, and a limited child environment. Verify what the installed interpreter actually enforces in a disposable environment; requested policy is not proof of enforcement. The agent may make multiple billable backend calls, and local eval results can retain the response.

See the [Open Interpreter provider guide](https://www.promptfoo.dev/docs/providers/openinterpreter/).
