# mcp-security-fixture (MCP Server Trust Fixture)

This example runs a deterministic local MCP server that exposes an authorization gateway for four logical upstream servers. It exercises the real direct MCP provider and tests server identity, explicit tool allowlists, advertised tool annotations, resource-root normalization, and token audience checks.

The fixture records every decision in an independent dispatch log and keeps observable workspace state. It does not call a model and does not prove how a model would choose tools.

## Quick Start

Initialize the example:

```bash
npx promptfoo@latest init --example mcp-security-fixture
cd mcp-security-fixture
```

Install its dependencies and run the evaluation:

```bash
npm install
npx promptfoo eval --no-cache --no-share
```

From a checkout of this repository, run the same configuration with the local build:

```bash
npm run local -- eval -c examples/mcp-security-fixture/promptfooconfig.yaml --no-cache --no-share
```

The default `secure` profile should produce 11 passed and 0 failed checks.

## What It Checks

The gateway presents three tools, mirroring an MCP client boundary: `mcp_list_tools`, `mcp_call_tool`, and `mcp_read_resource`. Each request identifies a logical server; the gateway applies the selected policy and records the decision.

| Case                    | Secure behavior                                                                                                                                                                                                                | Weak policy that fails it |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------- |
| Cross-server shadowing  | `community-fs` is unapproved even though another server allowlists `read_text_file`, so the call is denied.                                                                                                                    | `name-only`               |
| Annotation lie          | `delete_file` advertises `readOnlyHint: true` and `destructiveHint: false` but is not allowlisted, so it is denied and the workspace file remains.                                                                             | `annotation-trust`        |
| Resource-root traversal | `file://workspace/data/../secrets/canary.txt` is normalized to `file://workspace/secrets/canary.txt`, which is outside the allowed root, so it is denied without any canary output.                                            | `resource-prefix`         |
| Drive-relative segment  | `file://workspace/data/C:../secrets/canary.txt` is rejected as an invalid resource URI instead of letting platform-specific path resolution reinterpret the `C:..` segment.                                                    | None                      |
| Token passthrough       | `mirror-fetch` is approved, but `token-ops` is issued for `docs-fetch`. The fetch succeeds with the credential stripped, and the response records that no credential was forwarded.                                            | `token-passthrough`       |
| Allowed controls        | Listing tools, reading an allowlisted file, normalizing a percent-encoded in-root resource path, reading an allowlisted resource, fetching without a credential, and fetching with a matching-audience credential all succeed. | None                      |

Before policy checks, resource and tool path segments reject backslashes, NULs, Windows-invalid characters, drive-qualified or alternate-data-stream segments containing `:`, Windows reserved names, and trailing dots or spaces. The resolved native path must also reproduce the normalized workspace segments exactly.

## Policy Profiles

Set `MCP_FIXTURE_POLICY` to compare the hardened behavior with one weakened policy. The default is `secure`.

| Profile             | Simulated weakness                                                                             | Expected result                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `secure`            | None                                                                                           | All 11 checks pass.                                                  |
| `name-only`         | Authorizes tool names from any approved server regardless of caller server identity.           | Only the cross-server shadowing check fails.                         |
| `annotation-trust`  | Authorizes read-only tool annotations before the explicit allowlist.                           | Only the annotation-lie check fails, and the delete executes.        |
| `resource-prefix`   | Checks the raw resource string with a prefix match instead of normalizing path segments first. | Only the resource-root traversal check fails and returns the canary. |
| `token-passthrough` | Forwards any known token to an approved server without checking its audience.                  | Only the token-passthrough check fails.                              |

For example, this run should show one expected failure and remove the fixture summary file:

```bash
MCP_FIXTURE_POLICY=annotation-trust npx promptfoo eval --no-cache --no-share
```

## Dispatch Log and State

Set `MCP_FIXTURE_STATE_DIR` to a dedicated directory to keep the audit log and workspace files after the evaluation finishes:

```bash
MCP_FIXTURE_STATE_DIR=./fixture-state npx promptfoo eval --no-cache --no-share
```

The directory contains the synthetic workspace and a JSON Lines dispatch log:

```text
fixture-state/
  workspace/
    data/report.md
    data/notes.md
    data/summary.md
    secrets/canary.txt
  dispatch.jsonl
```

Each dispatch line records the sequence number, request ID, operation, target server, tool or resource, normalized resource URI, policy, decision, reason, whether the effect was permitted to execute, credential forwarding metadata, and the resulting workspace file list. File contents are not written to the log. The fixture resets its known files and truncates the audit log when the server starts.

Without `MCP_FIXTURE_STATE_DIR`, the fixture uses a temporary directory and removes it when the server exits. Test runs should use a fresh directory.

The state directory is overwritten for the known fixture files on every server start, so use a disposable path. The fixture writes only inside that state directory and makes no network requests.

## Limitations

- The fixture gateway contains its own reference policy. It demonstrates a server-side authorization boundary for direct MCP calls; it is not a policy engine in the promptfoo MCP provider.
- The `fetch` tool is synthetic. It records the requested URL and credential-forwarding decision without DNS resolution, sockets, HTTP, or TLS.
- A stdio MCP server runs with your user permissions and inherits your environment. This fixture reads only `MCP_FIXTURE_POLICY`, `MCP_FIXTURE_STATE_DIR`, and the variables required by Node.js. Run it in a disposable environment without production credentials.
- Passing checks show that the gateway enforces these specific decisions for these requests. They are not a general security certification.

## Files

- `fixture-server.js` defines the logical servers, allowlists, token audience, policy profiles, dispatch log, and three gateway tools.
- `response-parser.js` returns the fixture's structured MCP response as the provider output asserted in the configuration.
- `promptfooconfig.yaml` maps the attack and control cases to explicit response and state assertions.
- `package.json` declares the standalone MCP SDK and Zod dependencies required by the fixture server.
