---
name: promptfoo-enterprise-targets
description: >
  Create, find, inspect, update, and verify saved team targets in Promptfoo
  Enterprise or Promptfoo Cloud through authenticated MCP. Own the full workflow.
  Consult promptfoo-provider-setup as a reference only for connection details.
  Use promptfoo-enterprise-setup for MCP sign-in and promptfoo-redteam-setup
  for scan design.
---

# Enterprise Targets

Save and verify the target in the user's Cloud team through Enterprise MCP.
No local CLI or YAML is required. Create a local config only if requested.
Do not start a scan.

## 1. Resolve the deployment and team

Use the authenticated Enterprise MCP connection for the intended deployment.
If needed, use `promptfoo-enterprise-setup` for MCP access, then resume here.
Check the available tools and schemas. The names below describe the current
interface. If the required operation is unavailable, report the blocker and
what remains unsaved. Do not substitute local YAML, the local `promptfoo` MCP
server, or direct API calls with browser or MCP credentials.

Resolve `organizationId` with `list_organizations` and `teamId` with `list_teams`
when required. Reuse unambiguous IDs. Ask when the deployment or team is unclear.
Listing access alone does not grant write access. Check permissions when exposed
and never change membership or permissions to complete the task.

## 2. Find or configure the target

For creation, search the team's existing targets first. Follow `list_providers`
pages using `nextCursor` as `cursor` until the search is complete. Resolve matches
before creating anything. Ask before turning a create into an update. For reads
and updates, confirm the team and saved ID. For a read, return only the requested
non-secret fields and stop.

Read [the saved-target mapping](references/saved-targets.md) before writing.
Build the MCP request directly. When supplying provider options, look up the
schema by provider implementation ID. For example, hosted HTTP and HTTPS use
`get_target_schema({ providerId: "http" })` and
`create_target({ organizationId, teamId, name, target: { id: "http", config }, stateful })`.
Put `url`, `method`, `body`, and `transformResponse` inside `config`. Hosted HTTP
MCP writes accept a response selector such as `json.output` for a top-level
`output` field. Avoid JavaScript functions and fallback expressions. Check the
entire `target` against the returned schema and the user's API examples or code.

Consult the provider skill's [HTTP guidance](../promptfoo-provider-setup/references/http-provider.md)
or [provider patterns](../promptfoo-provider-setup/references/provider-patterns.md)
as references only. Keep control here and skip its local setup and eval workflow.
The deployment schema takes precedence. If a required behavior cannot be represented,
explain the gap before saving. Confirm the intended runner can access the endpoint,
files, and secret references or report what remains unknown.

## 3. Save and verify through MCP

Call `create_target` for creation. For an authorized edit, call `update_target`
with the saved `targetId` in the same scope. Omit `target` for metadata-only edits.
Supplying it replaces all options and inputs. Require the complete intended
configuration and preserve unrelated settings and secret references. Never move a target
between teams unless explicitly requested. Correct clear schema rejections before
resubmitting. After a timeout or disconnect, look up the target before retrying.
Stop if the outcome is uncertain.

Capture the returned `target.id`. Verify it in the same organization and team by
reading the record or paging through `list_providers` again. Match the saved ID,
name, and type. Check other requested fields only when exposed. An identity-only
list cannot verify configuration and may omit CLI targets. If readback fails,
report the returned ID and verification gap. Never create a second target to fix it.

Report the team, saved ID, changes, and what MCP confirmed. Distinguish a saved
record from a working connection and a completed scan.

## 4. Optional connection check

Skip this step unless live testing is authorized. Prefer an MCP connection test
if available. For a CLI fallback, use only the read-only steps of the
[shared prerequisite check](../promptfoo-provider-setup/references/local-prerequisites.md)
and check [CLI validation requirements](references/saved-targets.md#optional-cli-validation).
With a CLI authenticated to the same deployment and a supported Cloud UUID,
run `promptfoo validate target -t <saved-uuid>` without YAML. Skip this for MCP-only
requests. For a confirmed configuration error, correct the same ID through
`update_target` within the authorized scope, verify through MCP, and retest once.
Stop and report persistent failures or missing local prerequisites separately.
