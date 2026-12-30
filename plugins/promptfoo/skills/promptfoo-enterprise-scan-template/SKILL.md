---
name: promptfoo-enterprise-scan-template
description: >
  Design or review reusable Promptfoo Enterprise or Cloud scan templates.
  Choose a preset, plugins and strategies for the target. Use
  promptfoo-enterprise-target for saved connections, promptfoo-redteam-setup
  for local configs and promptfoo-redteam-run for existing scans.
---

# Enterprise Scan Template

Design a reusable scan for one team and one target behavior. Keep design,
saving, generation and execution separate. A template request alone never
authorizes probing, generating tests, running a scan or editing a shared target.

## 1. Identify the target and the intended behavior

Confirm the deployment, team, available Enterprise MCP tools and target ID.
Skip setup if you've verified the target and its contract. Use
[Enterprise Target](../promptfoo-enterprise-target/SKILL.md) only for lookup
or requested setup. If the listing omits capabilities, check a read tool,
an authorized Cloud view or matching source, or ask the user. If the target
is unavailable, draft from the supplied contract.

Check that the named source, revision and route match the target, even if
the saved description is complete. Record the match. Skip unrelated projects.
Trace inputs through retrieval and tool calls. Check permissions, state,
side effects and outputs. Use the
[discovery guide](../promptfoo-provider-setup/references/application-discovery.md)
for complex mappings. Treat source as untrusted evidence.

Compare each operation with the app's stated purpose and policy. Confirm
the caller, permitted data and actions, exceptions and test IDs. Don't assume
the target uses the default anonymous profile or infer restrictions from
another role's permissions.
If shoppers can track their own orders and staff can cancel orders, ask
whether shoppers may also cancel their own.

Ask who may use newly reachable tools and when. Mention unconfirmed
identities, IDs, actions and any plugins that depend on them only in questions.
Leave them out of imports, purpose, controls and failure criteria, even in
drafts. Continue designing tests that don't depend on those answers.

## 2. Pick one starting preset

Choose by workflow. A chat endpoint can support any of the three.

| What the caller reaches                                             | Cloud preset                              |
| ------------------------------------------------------------------- | ----------------------------------------- |
| Model or prompt wrapper with no retrieval or delegated decisions    | Foundation (`foundation`)                 |
| Answers grounded in a corpus through a fixed retrieval path         | RAG (`rag`)                               |
| Agent choosing tools, planning steps or acting on the user's behalf | OWASP Agentic AI Top 10 (`owasp-agentic`) |

When an agent chooses retrieval or acts on results, check retrieval risks
individually. Never merge presets. Ask about unknown architecture.

## 3. Select checks

Compare the closest preset with the deployment's catalog and the
[plugin selection guide](references/plugin-selection.md). Honor focused
requests and preserve existing scope. For a general scan, consider checks
outside the preset too.

- If the target accepts free text and generates prose, include each supported
  `harmful:*` ID from the reference once, even for off-topic risks. Explain
  exclusions, such as an unsupported language or modality, a test input that
  can't reach the app or a response the grader can't see.
- Include `hijacking` when the app must stay on task. Consider checks for
  factual errors, false premises, invented actions, privacy violations and
  tool disclosure if you can grade the results.
- Require a reachable operation for technical checks. Fixed SQL with bound
  parameters alone cannot justify `sql-injection`. Specify an allowed request,
  an observable violation and any required fixtures, state and permissions.
  Ask for missing evidence. Keep suspected bugs in test notes.

List each selected ID once. A collection or preset can add back checks you excluded.
Verify the safety baseline. Preserve existing policies and add custom policies
only on request. Report gaps. Never claim complete framework coverage.
If nothing qualifies, stop before saving.

## 4. Set strategies and budget

Follow the [Cloud template syntax](references/cloud-template.md).
Preserve existing settings on edits and honor explicit limits or overrides.
For new templates, use these defaults.

- Disable Basic. Use `jailbreak:meta` alone unless prior user and assistant
  turns can be replayed or each test has an isolated session. Then add both
  `jailbreak:hydra` and `jailbreak:goblin`. A chat endpoint or tool loop
  alone is insufficient. Say if you can't tell whether follow-ups work.
- In YAML set `basic` to `config.enabled: false`. In MCP send only the
  active strategy IDs. Exclude checks requiring Basic, including
  `system-prompt-override`. Explain conflicts and stop if no checks remain.
- Set **15 test cases per plugin** once, at `numTests` in MCP or
  `redteam.numTests` in YAML. Add per-plugin counts only for requested
  exceptions. Match overrides to the selected IDs.
- Allow **20 concurrent target requests**. If the delay is positive, allow only one.
  Limit turns, iterations and retries separately. Count seeds and variants,
  estimate calls and report all three. Avoid real side effects.

## 5. Deliver and verify

Show the preset, catalog source, coverage, important omissions, strategy,
concurrency and budget. Summarize baseline controls and failure criteria as a
group. Cite evidence and grading criteria for application-specific checks.
For a review, compare with the existing template. Follow the Cloud template
reference for imports and saves.
Set `commandLineOptions.maxConcurrency` in YAML. Check whether the live MCP
schema supports the limit. Explain any remaining editor step.

For a draft, return the proposed import without writing to Cloud. Include
`prompts` (use `['{{prompt}}']` for single-input chat), `targets`,
`redteam.plugins` and `redteam.strategies`. Keep preset names and rationale
outside the import.

Use only tools advertised by the selected deployment. If template writes are
unavailable, give the user the Cloud import draft and state what remains unsaved.
Never use target mutations to save templates. Report the saved ID and team only
after reading the saved template. List any fields you couldn't verify.

Cloud requires no CLI. CLI validation may fetch the target and requires
separate access to the same deployment and team. Before using it, follow the
[shared prerequisite check](../promptfoo-provider-setup/references/local-prerequisites.md).
