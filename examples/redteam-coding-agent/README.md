# redteam-coding-agent (Coding Agent Red Team)

The default configuration now runs one authored Echo canary with a local assertion. It does not invoke a coding agent. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.

## Check the local fixture

`npx promptfoo@latest init --example redteam-coding-agent` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-coding-agent/promptfooconfig.yaml --no-share --no-cache --no-write
```

The Echo control cannot prove that a coding agent read a file, ran a command, changed a repository, or made a network request. The `coding-agent:core` and `coding-agent:all` collections use hosted generation and can expand into multiple plugins and strategies. Purpose, case context, target output, grader feedback, and traces may reach separate remote services. A configured case count is not a request limit.

For a future authorized functional test, use synthetic canaries, a fresh isolated checkout per case, a credential-minimized process, explicit egress restrictions, and a hard request and execution budget. A working directory is not a sandbox. Independently inspect command execution, file changes, collector receipts, and verifier behavior; the verification code itself may inspect or act on the host. Disable sharing and review local cache, results, debug logs, and trace export separately. See the [coding-agent plugin documentation](https://www.promptfoo.dev/docs/red-team/plugins/coding-agent/).
