---
sidebar_label: Remote Generation Errors
description: Diagnose approved remote-generation connectivity, proxy and TLS issues, missing cases, alias expansion, and actual counts without bypassing network policy.
---

# Remote Generation Errors

Remote generation contacts the configured generation service, Promptfoo-hosted by default. A connection failure can come from DNS, TLS trust, proxy settings, service availability, or an organization's egress policy.

## Checking Connectivity

If your policy permits it, check the public version endpoint without including test data or credentials:

```bash
curl --fail --show-error https://api.promptfoo.app/version
```

A successful version request establishes connectivity to that endpoint only; it does not validate access to every generation route. A failure does not by itself identify its cause.

## Common Solutions

Ask the network or security team to approve the necessary hostname and HTTPS route, inspect relevant status codes, and configure the organization's approved proxy or certificate trust. Do not move testing to a personal network to bypass policy.

If an approved proxy is required, set its URL through your environment, without putting credentials in shell history:

```bash
export HTTPS_PROXY=http://proxy.example.org:8080
```

The proxy is another recipient of traffic metadata and, depending on TLS inspection, content. Use synthetic inputs when collecting diagnostics and restrict access to logs; verbose output may contain configuration or case data.

## Why Are Fewer Tests Generated Than Requested?

Possible causes include missing plugin configuration, dataset or service errors, refusals, quotas, rate limits, unavailable credentials, and remote-only features being disabled. Compare requested counts with actual generated cases, skips, and errors for each expanded plugin. `--strict` detects plugins reported with zero generated cases; it does not guarantee the complete requested count.

## Is Test Generation Capped?

`numTests` is a requested count per plugin, not a global request or cost limit. Framework aliases can expand into many plugins, and adaptive strategies can make extra target, attacker, or grader calls. Concurrency limits simultaneous work rather than the total number of requests.

Start with one relevant plugin and a small count:

```yaml
redteam:
  numTests: 1
  plugins:
    - excessive-agency
  strategies:
    - basic
```

Review the selected feature's own iteration limits, actual generated counts, recipients, and costs before expanding a run.

## Alternative Options

For supported paths, configure a local generator, use an approved self-hosted generation service, or author synthetic cases directly. A locally running CLI can still contact hosted targets or graders, and remote-only plugins may be unavailable. See [Data Handling and Privacy](/docs/red-team/troubleshooting/data-handling/).

Some pipelines set `OPENAI_API_KEY` for target providers or other non-red-team steps. If a remote-only plugin or strategy reports that remote generation is disabled, set `PROMPTFOO_ENABLE_REMOTE_GENERATION=true` or pass `--remote` for that run. This opts back into hosted remote generation where supported. If you need to keep Promptfoo-hosted endpoints disabled, use `PROMPTFOO_REMOTE_GENERATION_URL` to point at a self-hosted generation endpoint instead.

## Getting Help

Share minimal status and version information with [support](/contact/). Remove prompts, outputs, credentials, headers, and private URLs from diagnostics.
