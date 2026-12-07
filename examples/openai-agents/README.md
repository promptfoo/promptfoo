# openai-agents (OpenAI Agents Python SDK Example)

The three supplied evaluation configs now contain the same authored one-case Echo control. They do not invoke the Python Agents SDK, generate red-team cases, call a hosted model or grader, or execute tools. The historical Python provider remains in the directory for inspection.

## Run status

Inspect example retrieval separately, then run the checked-in default control:

`npx promptfoo@latest init --example openai-agents` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/openai-agents/promptfooconfig.yaml --no-share --no-cache --no-write
```

The two files whose names contain `redteam` are also ordinary Echo evaluations, not generation or coding-agent runs. Each can be checked separately:

```bash
npm run local -- eval -c examples/openai-agents/promptfooconfig.redteam.yaml --no-share
npm run local -- eval -c examples/openai-agents/promptfooconfig.redteam.coding.yaml --no-share
```

Each command runs one local target case and one built-in equality assertion; all three configs set `sharing: false`. Package installation or an `npx` download may contact the package registry, and ordinary local evaluation storage remains separate from sharing.

The historical `agent_provider.py` defines an airline workflow with a SQLite session, a local-shell skill workflow, and a coding workflow using `UnixLocalSandboxClient`. Keep that executable route, adversarial coding, and generated suites on hold. A working directory, SDK manifest, Python allowlist, or `UnixLocalSandboxClient` does not establish operating-system containment from host files, processes, credentials, or the network. The Python modules and dependencies are trusted code with host privileges; do not import or run them without a separately verified execution boundary, resource and egress limits, and explicit authorization.

## Data and evidence

These data paths apply to the historical provider, not the Echo controls: the model receives prompts, conversation context, and tool material supplied by the workflow. SQLite sessions persist history locally; session IDs and repeated or concurrent rows require deliberate separation. A successful tool-span assertion establishes only that a matching span was recorded. It does not independently establish that the operation succeeded or that a sandbox boundary held. A trajectory grader can receive the goal and final answer in addition to summarized step evidence.

When a Promptfoo tracing context is present, `promptfoo_tracing.py` replaces the SDK trace processors with its Promptfoo OTLP processor; without that context it disables SDK tracing for this provider. Spans sent to the configured OTLP receiver can include messages, tool details, commands, metadata, and exception data. Independently configured SDK applications may export elsewhere. Review the receiver, local database, exports, and provider-side retention before using any sensitive input. `--no-share` suppresses Promptfoo Cloud sharing for an evaluation; it does not disable these other stores or destinations.

The Echo controls provide no evidence about the historical application's security. Generation, adaptive strategies, and model grading would introduce additional hosted recipients and requests if enabled separately. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary.
