# Agent Skill Fixtures

Fixtures in this directory exercise the shared plugin skills end to end. Keep
them small and safe to run locally. The eligibility eval uses a live agent;
other fixtures are deterministic.

## Fixture Matrix

Use directory prefixes to show ownership:

- `enterprise-scan-templates` for read-only Cloud template design and plugin selection
- `enterprise-setup` for simulated OAuth configuration and sign-in
- `enterprise-targets-*` for `promptfoo-enterprise-target` (read-only Codex eval,
  see `test/agentSkills/AGENTS.md` for isolated setup)
- `evals-*` for `promptfoo-evals`
- `provider-setup-*` for `promptfoo-provider-setup`
- `redteam-eligibility` for the live eligibility and routing eval
- `redteam-setup-*` for `promptfoo-redteam-setup`
- `redteam-run-*` for `promptfoo-redteam-run`

When adding a fixture, update `test/agentSkills/promptfooPlugin.test.ts` so the
expected matrix remains explicit.

## Config Rules

- Include the Promptfoo YAML schema comment in config files.
- Prefer `{{env.VAR}}` placeholders for secrets; never commit real keys.
- Keep local provider paths valid from the command working directory.
- Use `--no-cache` and `--no-share` in runnable examples.
- For generated redteam YAML with relative `file://./target.*` paths, keep the
  generated file beside the target or use repo-root-relative paths.

## Python Fixtures

- Use `file://provider.py` or `file://provider.py:function_name` intentionally.
- Expose `call_api(prompt, options, context)` unless a suffix names another
  function.
- Return dictionaries with `output`, or `error` for failures.
- For Python redteam graders, `output` should be a JSON string with `pass`,
  `score`, and `reason`.
- Anchor imports of nearby fixture app code with
  `Path(__file__).resolve().parent`.
- Run Ruff before committing Python fixture changes:

```bash
python3 -m ruff check --select F401,F841,I --fix
python3 -m ruff format --check
```

## Validation

From the repo root:

```bash
npx vitest run test/agentSkills
for config in $(find test/fixtures/agent-skills -name promptfooconfig.yaml -o -name redteam.yaml | sort); do
  npm run local -- validate config -c "$config"
done
```

The optional live eligibility eval uses the Claude Agent SDK with
`ANTHROPIC_API_KEY`. Follow the command in `redteam-eligibility/promptfooconfig.yaml`.
Keep the model's tools limited to bundled skills. The fixture supplies source
text from a fixed file list and compares citations against those files locally.
