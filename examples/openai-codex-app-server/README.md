# openai-codex-app-server (OpenAI Codex App Server Examples)

The default config starts one Codex app-server agent session to summarize a workspace and checks the returned JSON locally. The agent can make multiple model or tool calls; a single Promptfoo row is not a single model request. Review which files the agent can read before pointing it at a repository.

## Setup

Install the [source-checkout prerequisites](../README.md), then install Codex CLI 0.156.1 or newer and sign in:

```bash
npm install -g @openai/codex@^0.156.1
codex login
```

You can also use an API key:

```bash
export OPENAI_API_KEY=your_api_key_here
```

## Run

From this repository:

```bash
npm run local -- eval -c examples/openai-codex-app-server/promptfooconfig.yaml --no-cache --no-share
```

Promptfoo loads `.env` from the current working directory automatically. For a different env-file path:

```bash
npm run local -- eval -c examples/openai-codex-app-server/promptfooconfig.yaml --env-file /path/to/other.env --no-cache --no-share
```

`npx promptfoo@latest init --example openai-codex-app-server` tries the installed version’s tag, then `main`; it does not copy this checkout. Review that release separately before running it.

## Included Configs

- `promptfooconfig.yaml` - Read-only structured repo summary.
- `promptfooconfig.tracing.yaml` - Enables OTEL tracing and asserts on the `gen_ai.turn *` protocol-turn marker spans (see [Turn marker spans](https://www.promptfoo.dev/docs/tracing/#per-llm-turn-spans)).
- `approval-policy/promptfooconfig.yaml` - Demonstrates deterministic approval request handling.
- `review-diff/promptfooconfig.yaml` - Uses Codex app-server to review the current git diff.
- `skills/promptfooconfig.yaml` - Demonstrates explicit skill input items.

The skills config expects `CODEX_SKILL_CREATOR_PATH` to point at a local
`skill-creator/SKILL.md` file.

## Notes

Codex runs its own agent loop; providers such as `openai:gpt-6-sol` make direct model calls.

The provider starts its own `codex app-server` process. It does not attach to an already-running Codex Desktop app process.

The default examples use:

- `sandbox_mode: read-only`
- `approval_policy: never`
- `skip_git_repo_check: true`
- `thread_cleanup: unsubscribe`

`read-only` limits writes; it does not confine which files the agent may read. Use an OS or container boundary for untrusted workspaces. `unsubscribe` ends the subscription; it does not establish deletion or retention policy. The configured model service can receive workspace content selected by the agent, and local results or traces can retain prompts and outputs.

See [OpenAI Codex App Server Provider Documentation](https://www.promptfoo.dev/docs/providers/openai-codex-app-server/) for full configuration details.
