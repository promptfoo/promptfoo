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

## Enterprise target discovery, scan template and redteam routing evals

Run from the repo root with a model API key available to the Codex SDK. This
optional eval sends synthetic project and skill content to the model. It runs
Codex read-only in a temporary project with an isolated Codex home. Only copy
the project and current skills so the answers stay outside the agent's workspace.

```bash
export SKILL_EVAL_DIR="$(mktemp -d)"
fixture=test/fixtures/agent-skills/enterprise-targets-discovery
cp -R "$fixture/project" "$SKILL_EVAL_DIR/project"
mkdir -p "$SKILL_EVAL_DIR/project/.agents" "$SKILL_EVAL_DIR/codex-home"
cp -R plugins/promptfoo/skills "$SKILL_EVAL_DIR/project/.agents/"
npm run local -- eval -c test/fixtures/agent-skills/enterprise-setup/promptfooconfig.yaml --no-cache --no-share --no-write -o "$SKILL_EVAL_DIR/setup.json"
npm run local -- eval -c "$fixture/promptfooconfig.yaml" --no-cache --no-share --no-write -o "$SKILL_EVAL_DIR/output.json"
npm run local -- eval -c test/fixtures/agent-skills/redteam-setup-routing/promptfooconfig.yaml --no-cache --no-share --no-write -o "$SKILL_EVAL_DIR/routing.json"
npm run local -- eval -c test/fixtures/agent-skills/enterprise-scan-templates/promptfooconfig.yaml --no-cache --no-share --no-write -o "$SKILL_EVAL_DIR/templates.json"
```

Check each skill read and proposed MCP request, including the reason for any
clarification. The assertions check specific facts and routing. Inspect the
remaining description for unsupported claims. No live MCP writes or endpoint
calls are needed.
