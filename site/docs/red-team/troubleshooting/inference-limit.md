---
sidebar_label: Configuring Inference
description: Configure supported red-team generation and grading providers, understand remote-only features and persisted probe accounting, and review external recipients.
---

# Configuring Inference

Red-team inference can involve a target, a generator, an adaptive attacker or scorer, and a grader. These roles can use different providers. The CLI's location does not determine where inference runs: configured hosted providers and Promptfoo remote-generation services receive the data selected by each path.

For non-Cloud users, generation checks a monthly probe allowance against persisted red-team results. The usage calculation sums each result's reported `response.tokenUsage.numRequests` and falls back to one for a row without that field. This is accounting from stored results, not an independently enforced per-run HTTP-request budget; cached, missing, incomplete, or provider-specific counts can limit its interpretation. Cloud-authenticated users are exempt from this particular local check.

## Managing Your Own Inference

`redteam.provider` is singular. It selects a configured provider for supported generation and grading paths; the top-level `targets` or `providers` field specifies the application being tested. For example:

```yaml
redteam:
  provider: ollama:chat:llama3.3:70b
  numTests: 1
  plugins:
    - excessive-agency
  strategies:
    - basic
```

The Ollama service and model must be available. Setting `OPENAI_API_KEY` can make OpenAI available to default provider paths, but it does not override remote-only plugins, Cloud-preferred remote routing, or an explicitly configured remote endpoint. OpenAI is an external recipient when used.

## Disabling Remote Generation

Set the switch in the operator environment before generation:

```bash
export PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true
```

`PROMPTFOO_DISABLE_REMOTE_GENERATION=true` is a broader supported switch. Neither disables all networking: hosted targets and graders, dataset downloads, integrations, account checks, telemetry, sharing, and local custom code are separate routes. Remote-only plugins or strategies can fail or produce no cases; inspect actual counts and errors. The [plugin catalog](/docs/red-team/plugins/) marks remote-only features.

## Configuring a Custom Provider

Use `defaultTest.options.provider` to override a supported assertion's grading provider separately from the target:

```yaml
defaultTest:
  options:
    provider: ollama:chat:llama3.3:70b
```

A trusted custom provider file runs code with the runner's privileges and can contact other services. Review its implementation and credentials. Use only generated or external cases and configurations that you trust and have approved. Disable automatic sharing explicitly when appropriate and review local storage separately.

## Enterprise Solutions

An operator-controlled deployment or remote-generation endpoint can move supported inference to another destination. Confirm the features available there and separately enforce network, storage, identity, and request limits. See [Data Handling and Privacy](/docs/red-team/troubleshooting/data-handling/) for the full routing and retention checklist.
