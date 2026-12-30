# Test skill selection and results

For the Codex SDK, copy the skills under test and their siblings to
`project/.agents/skills/`. Keep the eval config, answers and results outside
the project. Use a fresh Codex home with approved model access and a synthetic
project without secrets. Read-only access still lets the agent see files.

To see whether the agent chooses the skill on its own, ask ordinary questions
without naming the skill. Use one `{{request}}` prompt and a test for each
question. If you list both questions as prompts, each runs against both
tests. In this example, only the duplicate charge requires the billing policy.

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{{request}}'
providers:
  - id: openai:codex-sdk
    config:
      working_dir: '{{env.SKILL_EVAL_DIR}}/project'
      cli_env:
        CODEX_HOME: '{{env.SKILL_EVAL_DIR}}/codex-home'
      skip_git_repo_check: true
      sandbox_mode: read-only
      enable_streaming: true
tests:
  - vars:
      request: Which queue handles a duplicate charge? Reply with just its name.
    assert:
      - type: skill-used
        value: billing-triage
      - type: equals
        value: payments
  - vars:
      request: Capitalize the word billing. Return only the result.
    assert:
      - type: not-skill-used
        value: billing-triage
      - type: equals
        value: Billing
```

Set `SKILL_EVAL_DIR` to the absolute parent of both directories. Compare
versions with identical fixtures, model and settings. Review generated code or
configs before executing them in a disposable environment.

Inspect the answer and grades alongside `response.metadata.skillCalls` and
`attemptedSkillCalls`. Claude Agent SDK reports skill tool calls. Codex
infers use from a successful command naming a recognized `SKILL.md` path.
Inspect the command and result to confirm it read the file. A command that
prints the path can also succeed.

To see which commands Codex ran, add `deep_tracing: true` under
provider `config` and top-level `tracing: { enabled: true }`. In a private JSON
export, match each row's `traceId` to the commands and exit codes.

```bash
jq -r '.traces[] | .traceId as $id | .spans[].attributes |
  select(."codex.command") | [$id, ."codex.exit_code", ."codex.command"] | @tsv' output.json
```

1. Check the command, resolved skill path and exit code. Expand root aliases
   once. If `r1` maps to `.agents/skills`, `r1/billing-triage/SKILL.md` means
   `.agents/skills/billing-triage/SKILL.md`.
2. A failed command can still match the path in a `trajectory:step-count`
   check. A bad path may be missing from both metadata fields. Before
   trusting `not-skill-used`, confirm that `skill-used` passes on a known read.
3. Check which other guides the agent opened. Inspect the tool results and test any
   config it wrote. Validation alone can miss unsupported assertions.

Traces can contain prompts, tool arguments and results. Keep them private.
See the [skill testing guide](https://www.promptfoo.dev/docs/guides/test-agent-skills/)
for trajectory assertions and other providers.
