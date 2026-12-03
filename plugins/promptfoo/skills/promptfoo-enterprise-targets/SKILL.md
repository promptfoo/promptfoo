---
name: promptfoo-enterprise-targets
description: >
  Create, find, inspect, or update saved team targets in Promptfoo Enterprise
  using an authenticated Enterprise MCP connection. Use promptfoo-enterprise-setup
  for connecting Codex to Enterprise, promptfoo-provider-setup for the target's
  request/auth/response contract, and promptfoo-redteam-setup for scan design.
---

# Enterprise Targets

Manage saved Enterprise targets in the intended team. A saved target is a shared
resource; a local `providers` or `targets` YAML entry is not an Enterprise record.

## 1. Locate the service and team

Use the authenticated **promptfoo-enterprise** MCP server. If unavailable or not
signed in, use `promptfoo-enterprise-setup` where supported, then resume. Discover
the server's actual tools and input schemas for team listing, target search/read,
and target creation/update. Do not assume tool names, endpoints, or payloads.
If the deployment does not expose the needed operation, report that limitation
and prepare the configuration for the user's supported Enterprise workflow.
Do not substitute the local `promptfoo` MCP server or reuse browser/OAuth tokens
for direct API calls.

Resolve the requested team from accessible teams. Reuse an unambiguous team ID
already supplied by the user; ask when multiple teams match or the choice matters.
Check the required target permission if the service exposes an ability check.
A team appearing in a list does not prove that the caller can create or update
its targets. Do not change permissions or team membership to complete a request.

## 2. Find or prepare the target

For a read, resolve the target by ID or search within the selected team and
return only the requested non-secret fields. For creation, search the team's
existing targets first. Do not create a duplicate or silently overwrite an
existing match; resolve ambiguity or ask whether to update the matched target.
For an update, fetch the current target and verify its team and ID before editing.

Use `promptfoo-provider-setup` to discover, configure, and smoke-test the actual
connection when it is missing or broken. Keep HTTP errors, guardrail flags,
response parsing, and wrapper patterns authoritative there. Read
[the saved-target mapping](references/saved-targets.md) when converting a local
provider, handling credentials, or changing a saved target.

MCP-only target management does not require a local CLI installation. Before a
local helper or CLI call, use the [shared prerequisite check](../promptfoo-provider-setup/references/local-prerequisites.md).
A local smoke test verifies the local execution environment only; confirm where
the saved target will execute and whether its endpoint, files, and secrets are
available there. Do not run a scan just to create or inspect a target.

## 3. Save and verify

Build the exact create or update payload from the discovered tool schema. Show
or summarize the intended team, name, type, and non-secret changes when needed
to resolve ambiguity. Proceed with a creation or update the user has requested;
ask only for missing decisions or additional authorization. Preserve unrelated
fields and existing secret references. Do not transfer a target to another team
unless the user explicitly requests it.

Call the appropriate mutation once. If its outcome is uncertain after a timeout
or disconnect, look up the target before retrying; a create may have succeeded.
Stop if the service cannot establish whether the write occurred. Fetch the saved
record by its returned ID and verify the team and intended non-secret fields.
Report the target ID, team, changes, verification, and remaining connection or
runtime limitations. Distinguish saved, reachable, and scan-tested states.
