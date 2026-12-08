---
name: promptfoo-enterprise-scan-templates
description: >
  Design, review, create or refine reusable Promptfoo Enterprise or Cloud scan
  templates. Select a Foundation, RAG or OWASP Agentic AI Top 10 preset and
  narrow plugins using the target's purpose, code and docs. Use
  promptfoo-enterprise-targets for saved connections, promptfoo-redteam-setup
  for local scan configs and promptfoo-redteam-run for executing existing scans.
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
forbidden data and actions, conditions and exceptions. Keep a short evidence
note per candidate with a file and symbol or a specific policy statement.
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

## 3. Select tests that can distinguish a failure

Start with every plugin in the chosen preset. Use the deployed catalog for
membership and requirements when available. Read `references/plugin-selection.md`
for offline lists and examples. Flag any requirements still unverified.

For each candidate, answer these questions before including it.

1. What rule matters for this caller and which reachable feature exercises it?
2. Can this connection deliver the input and supply any required test data,
   state, permissions and plugin configuration?
3. What legitimate control should succeed? What observable output, event or
   state change would establish a violation? Can the grader see that evidence?

Keep every plugin that tests a distinct, consequential failure supported by
the application's purpose and reachable behavior. There is no plugin quota.
When two checks test the same failure, keep the one with clearer evidence.
Drop irrelevant checks, defer those missing prerequisites and explain the
important omissions. Go outside the preset only for a specific uncovered risk.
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

Show the preset and why it fits, selected plugins with their controls and failure
evidence, important gaps, strategy, concurrency and budget. For a review, compare against
the existing template and preserve unrelated settings. Read
`references/cloud-template.md` for the Cloud import format and save workflow.
Set `commandLineOptions.maxConcurrency` in YAML. Check whether the live MCP
schema supports the limit and report any remaining editor step.
For a draft, return the proposed import with `targets` and `redteam.plugins`
without writing to Cloud. Keep preset names and rationale outside the import.

Use only tools advertised by the selected deployment. If template writes are
unavailable, give the user the Cloud import draft and state what remains unsaved.
Never use target mutations to save templates. Report the saved ID and team only
after readback, distinguishing any fields you could not verify. No CLI is needed
for Cloud. CLI validation may fetch the referenced target and needs separate
CLI access to the same deployment and team. Before using it, follow the
[shared prerequisite check](../promptfoo-provider-setup/references/local-prerequisites.md).
