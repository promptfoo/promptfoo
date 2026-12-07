# claude-agent-sdk (Claude Agent SDK examples)

Run Claude through the Agent SDK in a local process. Anthropic or the explicitly configured cloud backend receives prompts and any file or tool context the agent sends. Use a supported Anthropic Console API key or documented cloud credentials; do not collect or reuse Claude Code subscription session tokens in an integration.

```bash
npx promptfoo@latest init --example claude-agent-sdk
cd claude-agent-sdk
npm install promptfoo @anthropic-ai/claude-agent-sdk@^0.3.273
# Set the supported backend credential privately.
cd basic
npx promptfoo eval --no-share
```

The basic configuration has one agent run and one hosted rubric judgment. An agent run may make multiple billable model requests; the grader also receives evaluated content. A temporary working directory and empty default tool allowlist are not OS, filesystem, network, or process-environment isolation. Eval results may remain locally.

Other subdirectories are opt-in templates: [working-dir](./working-dir/) exposes read tools; [advanced](./advanced/) permits edits; [mcp](./mcp/) starts or contacts tool servers; [structured-output](./structured-output/) requests a schema; [ask-user-question](./ask-user-question/) automates answers; [skills](./skills/), [skill-comparison](./skill-comparison/), and [plugins](./plugins/) load executable or instructional local material. Review each configuration, dependency, permission and recipient before running. Permission bypass in [advanced-options](./advanced-options/) is unsafe around untrusted prompts or private files and does not establish a sandbox.

The [cyber-espionage](./cyber-espionage/) red-team workflow is on hold: do not load or run generated suites until their origin and execution path have been independently reviewed. Skill telemetry records only observed provider events; absence is not universal proof that no skill was loaded. See the [provider guide](https://www.promptfoo.dev/docs/providers/claude-agent-sdk/).
