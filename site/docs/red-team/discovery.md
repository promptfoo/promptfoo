---
sidebar_position: 10
sidebar_label: Target Discovery
title: Target Discovery Agent
description: Review target discovery’s remote questions, cumulative target responses, profile, request limits, and logs before probing an authorized synthetic target.
---

# Target Discovery

Target discovery asks a configured target questions and sends the answers to a remote-generation service, Promptfoo-hosted by default. The resulting profile summarizes what the target **says** about its purpose, limits, tools, and users. It does not verify tool availability, permissions, authenticated identity, or actual system behavior.

## Usage

Use only an explicitly authorized, reviewed target configuration with synthetic data. The command makes live requests to that target and the generation service:

```sh
promptfoo redteam discover -c reviewed-target.yaml
```

Without `-c` or a Cloud target ID, the command can select the first provider from the working directory's configuration. Review the destination before running it. Remote discovery is unavailable when remote generation is disabled.

## When to use

Use discovery to draft questions for the operator or to suggest a `redteam.purpose` description. Compare its claims with authoritative configuration, scoped tool definitions, identity information, and observed behavior before adopting them. Do not paste real secrets or private target responses into setup forms.

## How it works

The CLI requests a question from the remote service, sends it to the target, appends the target's output to the answer history, and sends that cumulative history back to the service on subsequent turns. The request also carries task/version information, account email when available, and target context where applicable. The loop allows up to ten remote-service turns; it can send fewer target questions and may stop earlier. This is not a total network budget for the target's own internal calls.

The returned profile contains inferred purpose, limitations, tools, and user context. The CLI prints the profile, and debug logging can include raw target responses and remote-service data. Confirm the service's retention terms separately; the client cannot guarantee that responses are never stored. Restrict logs and use fictional values.

## Troubleshooting

A 400 or 404 response can indicate an unsupported task or an endpoint/version mismatch; first confirm the configured service and client version. For 401 or 403, check account authorization; for 429, check quota or rate limiting; for 5xx, check service availability. Share status and version information without raw prompts, outputs, headers, credentials, or private URLs.
