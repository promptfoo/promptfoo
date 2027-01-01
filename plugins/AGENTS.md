# Agent Plugin Bundles

This directory contains the Promptfoo agent plugin bundle. Read this file before
editing `plugins/promptfoo` or adding another plugin bundle.

## Promptfoo Plugin (shared Codex, Claude Code, and Copilot bundle)

`plugins/promptfoo` is a single bundle exposed by two repository marketplaces:

- Codex, via `.codex-plugin/plugin.json` and `.agents/plugins/marketplace.json`.
- Claude Code, via `.claude-plugin/plugin.json` and the repo-root
  `.claude-plugin/marketplace.json`.

Copilot CLI and VS Code reuse the Claude bundle. Both platforms discover `skills/`. Claude Code ignores `agents/openai.yaml`.
Keep both manifests named `promptfoo`. Release Please sets both versions to the
root npm version. The npm package includes the bundle and both catalogs.
Claude Code caches by version, so bundle updates ship with the next release.

Keep the public surface to the listed skills unless the product decision
changes:

- `promptfoo-enterprise-setup` (Codex Enterprise MCP connection)
- `promptfoo-enterprise-target` (saved Enterprise team targets)
- `promptfoo-enterprise-scan-template` (reusable Cloud scans)
- `promptfoo-evals`
- `promptfoo-provider-setup`
- `promptfoo-redteam-eligibility`
- `promptfoo-redteam-setup`
- `promptfoo-redteam-run`

Do not add a meta selector skill. Each platform routes from each skill's
frontmatter description (and, for Codex, the `agents/openai.yaml` default
prompt).

The standalone `plugins/promptfoo-evals` single-skill Claude bundle has been
retired; its eval skill is now the shared bundle's `promptfoo-evals`.

## Skill Layout

Each skill should keep:

- `SKILL.md` for concise workflow instructions and routing boundaries
- `agents/openai.yaml` for UI metadata
- `references/*.md` when concrete examples or longer patterns are needed
- `scripts/*` only when deterministic helper code is useful

Keep examples one reference hop away from `SKILL.md`; avoid README-style files
inside skill folders.

Skills that run Promptfoo share the local Node.js/Promptfoo prerequisite workflow
in `skills/promptfoo-provider-setup/references/local-prerequisites.md`. Link to
that reference rather than duplicating installation instructions. Keep it inside
the skills tree so whole-tree manual installs preserve the shared reference.
Enterprise target and scan template management use this check only when a local CLI or helper is needed.

## Provider And Redteam Assumptions

- Treat Python providers as first-class alongside JavaScript providers.
- Cover `file://provider.py` and `file://provider.py:function_name` wherever
  provider examples mention local code.
- Redteam setup/run skills assume remote generation is available. Do not add
  local-only or `PROMPTFOO_DISABLE_REMOTE_GENERATION` guidance unless the
  product direction changes.
- Deterministic local providers are acceptable for fixtures and QA examples,
  but the skills should steer real scans toward Promptfoo's normal generation
  and grading paths.

## Validation

From the repo root:

```bash
CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
python3 "$CODEX_HOME/skills/.system/skill-creator/scripts/quick_validate.py" plugins/promptfoo/skills/promptfoo-enterprise-setup
python3 "$CODEX_HOME/skills/.system/skill-creator/scripts/quick_validate.py" plugins/promptfoo/skills/promptfoo-enterprise-target
python3 "$CODEX_HOME/skills/.system/skill-creator/scripts/quick_validate.py" plugins/promptfoo/skills/promptfoo-enterprise-scan-template
python3 "$CODEX_HOME/skills/.system/skill-creator/scripts/quick_validate.py" plugins/promptfoo/skills/promptfoo-evals
python3 "$CODEX_HOME/skills/.system/skill-creator/scripts/quick_validate.py" plugins/promptfoo/skills/promptfoo-provider-setup
python3 "$CODEX_HOME/skills/.system/skill-creator/scripts/quick_validate.py" plugins/promptfoo/skills/promptfoo-redteam-eligibility
python3 "$CODEX_HOME/skills/.system/skill-creator/scripts/quick_validate.py" plugins/promptfoo/skills/promptfoo-redteam-setup
python3 "$CODEX_HOME/skills/.system/skill-creator/scripts/quick_validate.py" plugins/promptfoo/skills/promptfoo-redteam-run
npx vitest test/agentSkills/promptfooPlugin.test.ts --run
npm run f
```
