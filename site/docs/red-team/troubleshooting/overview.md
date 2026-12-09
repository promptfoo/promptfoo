---
sidebar_label: Overview
sidebar_position: 1
description: Troubleshoot Promptfoo red team scans, including attack generation, target connections, grading errors, false positives, and common configuration problems.
---

# Red Team Troubleshooting Guide

Common issues encountered when red teaming LLM applications with promptfoo.

## Quick Diagnostics

Run these commands to diagnose common red team issues:

```bash
# Check the configuration (loading providers can open connections)
npx promptfoo@latest validate -c promptfooconfig.yaml

# Send test requests to the configured targets with remote analysis disabled
PROMPTFOO_DISABLE_REMOTE_GENERATION=true npx promptfoo@latest validate target -c promptfooconfig.yaml

# Check the current shell without printing the key (does not load .env)
test -n "${OPENAI_API_KEY:-}" && echo 'OPENAI_API_KEY is set in this shell' || echo 'OPENAI_API_KEY is not set in this shell'
```

By default, HTTP target validation sends the provider configuration, response headers, raw and parsed responses, and any error to the configured Promptfoo API host for analysis. The second command disables that analysis. For HTTP targets with session testing enabled, a successful connection can still show `session: failed` and exit with status 1. Without remote analysis, you need to inspect the session responses yourself. The CLI does not populate custom input variables for this diagnostic, so a multi-input target may require a test case with representative values to verify connectivity.

Promptfoo can also load credentials from `.env` or `--env-file`; the shell check does not inspect those files. Replace `OPENAI_API_KEY` with the variable your provider uses.

## Common Issues Table

| Issue                                                                             | Description                                                                                                                 |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| [Attack Generation](/docs/red-team/troubleshooting/attack-generation)             | Configuration errors in system scope, permissions, or available actions can prevent effective attack generation.            |
| [Connection Problems](/docs/red-team/troubleshooting/connecting-to-targets)       | Authentication failures, rate limiting issues, and incorrect endpoint configuration can prevent successful API connections. |
| [Data Handling](/docs/red-team/troubleshooting/data-handling)                     | What data leaves your machine during red team testing and how to configure remote generation and telemetry.                 |
| [Linking Targets](/docs/red-team/troubleshooting/linking-targets)                 | Link custom providers to cloud targets using linkedTargetId to consolidate findings and track performance over time.        |
| [False Positives](/docs/red-team/troubleshooting/grading-results)                 | Insufficient system context or misconfigured grader settings can lead to incorrect vulnerability assessments.               |
| [Inference Limits](/docs/red-team/troubleshooting/inference-limit)                | Usage limits on cloud-based inference services can restrict test case generation, attack execution, and evaluation.         |
| [Multi-Turn Sessions](/docs/red-team/troubleshooting/multi-turn-sessions)         | Session management issues can disrupt conversation context in both client and server-side implementations.                  |
| [Multiple Response Types](/docs/red-team/troubleshooting/multiple-response-types) | Response parsing errors occur when handling non-standard formats, guardrails, or error states.                              |
| [Remote Generation](/docs/red-team/troubleshooting/remote-generation)             | Corporate firewalls may block access to remote generation endpoints due to security policies around adversarial content.    |

## Related Documentation

- [Best Practices for Configuring AI Red Teaming](/docs/red-team/troubleshooting/best-practices)
- [Red Team Quickstart](/docs/red-team/quickstart/)
- [Configuration Guide](/docs/configuration/guide/)
