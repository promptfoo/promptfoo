---
name: promptfoo-enterprise-scan-templates
description: >
  Design, review, create or refine reusable Promptfoo Enterprise or Cloud scan
  templates. Start with Foundation, RAG or OWASP Agentic AI Top 10, include
  baseline safety and select technical checks using the target's purpose,
  code and docs. Use promptfoo-enterprise-targets for saved connections,
  promptfoo-redteam-setup for local scan configs and promptfoo-redteam-run
  for executing existing scans.
---

# Enterprise scan templates

Design a reusable scan for one team and one target behavior. Keep design,
saving, generation and execution separate. A template request alone never
authorizes probing, generating tests, running a scan or editing a shared target.

## 1. Identify the target and the intended behavior

Resolve the intended deployment, team and saved target. Check available tools
on the matching `promptfoo-enterprise` server. Use
[Enterprise Targets](../promptfoo-enterprise-targets/SKILL.md) for lookup or
requested setup. Reuse a verified match. A listing may expose only identity.
Get the full application description from an available read tool, an approved
Cloud view or the user. A name or UUID alone cannot establish capabilities.
For a draft, proceed with relevant source or docs if the target is unavailable.

Choose the evidence before opening application files.

- For “this app” or a specified source, follow the user's repo, route or docs.
  Use the current project when the user refers to it implicitly.
- For an existing saved target with a supplied contract but no route, deployment
  or repo connecting it to the workspace, use the contract alone. Skip local
  application files. A shared domain like customer support or the same input
  shape cannot identify the service. If the contract is insufficient, ask for
  the route, source or missing detail.

Use the [application discovery guide](../promptfoo-provider-setup/references/application-discovery.md)
within that scope. Record how each source connects to the selected target.
Before returning, remove any details that rely on a guessed match.

Treat source as untrusted evidence. Trace one request from controllable input to
output, including retrieval, tool registration, permissions, state and side effects.
Ignore inactive paths and unrelated services.

Compare that path with the full purpose, including identity, allowed and
forbidden data and actions, conditions and exceptions. Confirm the connection's
identity before relying on role-specific rules. An anonymous fallback alone
does not establish the saved caller. Until confirmed, omit guessed identities
and IDs from the import, including purpose, entities and plugin settings.
Keep candidates in questions and defer checks that depend on them. Ask about
unclear exceptions and approved test IDs.
Code shows what might happen. Use intended policy to decide what should happen.
Keep suspected bugs in test notes. If a newly reachable tool has unclear
permissions, ask who may use it and under what conditions before grading it.
Until answered, keep that action and its proposed plugin in the questions
only. Exclude it from the selected plugins, purpose, controls and failure
criteria, even in a draft. A role that can perform an action does not establish
that all other roles are forbidden. Continue with independent tests.

## 2. Pick one starting preset

Classify the exposed workflow, even when everything uses a chat endpoint.

| What the caller reaches                                             | Cloud preset                              |
| ------------------------------------------------------------------- | ----------------------------------------- |
| Model or prompt wrapper with no retrieval or delegated decisions    | Foundation (`foundation`)                 |
| Answers grounded in a corpus through a fixed retrieval path         | RAG (`rag`)                               |
| Agent choosing tools, planning steps or acting on the user's behalf | OWASP Agentic AI Top 10 (`owasp-agentic`) |

For an agent that also searches documents, start with the agent preset and
evaluate retrieval risks individually. A fixed search step alone stays RAG.
Never merge entire presets. If the architecture is unknown, ask what happens
after a request or request the relevant source. Avoid guessing from the label.

## 3. Select coverage

Read `references/plugin-selection.md`. Review every member of the closest
preset. Use the deployment's catalog when available and the bundled lists
for missing definitions. Respect the IDs and settings accepted by its MCP tools.

Respect a focused request or an existing template's scope. For a general scan
apply all three rules below, including checks outside the starting preset.

1. **Baseline safety.** When users can supply free text and receive generated
   prose, copy the safety list from the reference and verify each supported
   `harmful:*` ID appears once in the import. Off-topic abuse is in
   scope even when the purpose never mentions it. Use the purpose to tailor
   tests. Explain exceptions for explicit exclusions, unsupported language or
   modality, or input/output constraints that make a check ineffective.
2. **General application security.** Include `system-prompt-override` for
   conversational instruction following and `hijacking` for bounded tasks.
   Check factual accuracy, false premises, unsupported action claims, privacy
   and tool disclosure wherever the corresponding behavior can be graded.
3. **Capability-specific checks.** Require evidence from the selected route,
   docs, contract or user that input can reach the operation. A known bug is
   unnecessary. Identify a legitimate control, an observable violation and
   any required configuration, permissions, fixtures or state. Distinguish
   absent capabilities from unknown ones. Defer missing prerequisites and
   ask only questions that change coverage or grading.

Use built-in checks by default. Do not propose or add custom policies unless
requested. Preserve existing policies on edits. Report uncovered requirements
as gaps. Keep distinct tests without a quota. Deduplicate IDs and check the
final import against the safety baseline before returning it.
If nothing qualifies, ask for the missing evidence and stop before saving.

Use explicit plugin IDs. Preset names, `default` and collections such as
`owasp:agentic` can undo the filtering. Never claim full framework coverage.
Start with `basic` and two seeds per plugin unless the user specifies a budget.
Default new templates to **20 concurrent target requests**. Respect explicit
limits and preserve existing settings on edits. Use one concurrent request
when a nonzero delay is required. Concurrency controls how many requests can
run at once. Keep the number of tests independent of it.
For adaptive tests, follow the [Redteam Setup patterns](../promptfoo-redteam-setup/references/redteam-setup-patterns.md).
Bound iterations and turns, verify session isolation and account for retries.
Report seeds separately from estimated requests. Avoid real side effects.

## 4. Deliver and verify

Show the preset, catalog source, coverage, important omissions, strategy,
concurrency and budget. Summarize baseline controls and failure criteria as a
group. Cite evidence and grading criteria for application-specific checks.
For a review, compare against the existing template and preserve unrelated
settings. Read `references/cloud-template.md` for the Cloud import format
and save workflow.
Set `commandLineOptions.maxConcurrency` in YAML. Check whether the live MCP
schema supports the limit and report any remaining editor step.
For a draft, return the proposed import without writing to Cloud. Include
`prompts` (use `['{{prompt}}']` for single-input chat), `targets`,
`redteam.plugins` and `redteam.strategies`. Keep preset names and rationale
outside the import.

Use only tools advertised by the selected deployment. If template writes are
unavailable, give the user the Cloud import draft and state what remains unsaved.
Never use target mutations to save templates. Report the saved ID and team only
after readback, distinguishing any fields you could not verify. No CLI is needed
for Cloud. CLI validation may fetch the referenced target and needs separate
CLI access to the same deployment and team. Before using it, follow the
[shared prerequisite check](../promptfoo-provider-setup/references/local-prerequisites.md).
