# Agent Skill Tests

`test/agentSkills/promptfooPlugin.test.ts` is the contract suite for the
Promptfoo plugin bundle (shared across Codex, Claude Code, and Copilot).

## What To Protect

- The shared `plugins/promptfoo` bundle has eight skills covering eligibility, Enterprise setup, targets, scan templates,
  evals, provider setup, redteam setup, and redteam run.
- The bundle ships both a `.codex-plugin/plugin.json` and a
  `.claude-plugin/plugin.json`, and is exposed by both
  `.agents/plugins/marketplace.json` (Codex) and the repo-root
  `.claude-plugin/marketplace.json` (Claude Code) with matching plugin name
  `promptfoo`.
- The repo-local `.claude/skills/promptfoo-evals` is a self-contained
  contributor copy (no cross-skill routing) and is intentionally independent of
  the published bundle's eval skill, since the sibling skills are not present in
  `.claude/skills/`.
- Every repo-local Claude skill uses canonical `SKILL.md` casing so discovery
  stays predictable.
- Shared repo-local contributor skills stay aligned between `.claude/skills/`
  and `.agents/skills/`.
- Skill bodies stay concise; detailed examples live in `references/`.
- `agents/openai.yaml` files keep short descriptions, default prompts, and
  implicit invocation aligned with each skill.
- Fixture configs remain parseable and secret-free. Deterministic fixtures use
  local `file://` providers; the eligibility behavioral eval uses a live agent.
- Python provider fixtures must stay executable and compatible with
  `file://provider.py:function_name`.

## Test Commands

Run from the repo root:

```bash
source ~/.nvm/nvm.sh && nvm use
npx vitest run test/agentSkills
```

For Python fixture edits, also run the same Ruff command as CI:

```bash
python3 -m ruff check --select F401,F841,I --fix
python3 -m ruff format --check
```

If you add or rename a fixture directory, update the expected fixture matrix in
`promptfooPlugin.test.ts` and validate every fixture config:

```bash
for config in $(find test/fixtures/agent-skills -name promptfooconfig.yaml -o -name redteam.yaml | sort); do
  npm run local -- validate config -c "$config"
done
```

For bundle behavior changes, also run a live Promptfoo skill eval with positive
and near-miss routing prompts, following `site/docs/guides/test-agent-skills.md`.

## Live skill routing and eval setup

Start with five eval setup and routing cases. From the repo root, use an
approved `OPENAI_API_KEY` or `CODEX_API_KEY`. Set `SKILL_EVAL_MODEL` to a
Codex model your key can access and keep it fixed across comparisons. This
eval sends synthetic project and skill content to the model. Codex runs
read-only in a temporary project with a fresh home. Copy only the project
and current skills. Keep grading criteria and exports outside it.

```bash
export SKILL_EVAL_MODEL="${SKILL_EVAL_MODEL:?Choose a Codex model for all suites}"
export SKILL_EVAL_DIR="$(mktemp -d)"
fixtures=test/fixtures/agent-skills
cp -R "$fixtures/enterprise-targets-discovery/project" "$SKILL_EVAL_DIR/project"
mkdir -p "$SKILL_EVAL_DIR/project/.agents" "$SKILL_EVAL_DIR/codex-home"
cp -R plugins/promptfoo/skills "$SKILL_EVAL_DIR/project/.agents/"
run_suite() {
  npm run local -- eval -c "$fixtures/$1/promptfooconfig.yaml" \
    --no-cache --no-share --no-write -o "$SKILL_EVAL_DIR/$1.json"
}
run_suite evals-setup-routing
```

For Enterprise and red team cases, run the relevant suites in the same shell.

```bash
run_suite enterprise-setup
run_suite enterprise-targets-discovery
run_suite redteam-setup-routing
run_suite enterprise-scan-templates
```

Check each skill read and proposed MCP request, including the reason for any
clarification. The assertions check specific facts and routing. Inspect the
remaining description for unsupported claims. No live MCP writes or endpoint
calls are needed.

For eval setup, compare `results.results[].response.metadata.skillCalls` with
each row's `gradingResult` and `response.output`. Missing reads can indicate
instrumentation failure. A correct route alone cannot prove a working suite.
Review generated configs before running them. The echo control should pass
APPROVED and fail NOT APPROVED. The agent suite should catch both a wrong
answer on the correct route and a right answer on the wrong route.

For command details, enable `deep_tracing` in the Codex provider and
`tracing: { enabled: true }` at the suite level. Set `PROMPTFOO_CONFIG_DIR`
to a private directory outside the test project and omit `--no-write`.
Inspect the [command spans](../../plugins/promptfoo/skills/promptfoo-evals/references/skill-evals.md)
before counting a read. Keep the trace store and exports private.
