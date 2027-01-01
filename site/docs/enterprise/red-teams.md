---
sidebar_label: Running Red Teams
sidebar_position: 40
title: Running Red Teams in Promptfoo Enterprise
description: Configure enterprise-grade red team assessments with custom plugins, scheduling, and compliance reporting for production LLMs
keywords:
  [red teams, red teaming, llm security testing, adversarial attacks, llm vulnerability scanning]
---

# Running Red Teams

[Promptfoo Enterprise](/docs/enterprise/) lets your team share targets, plugin collections, and scan templates.

## Connecting to Promptfoo

When using Promptfoo-hosted services, your browser and CLI need access to the relevant `*.promptfoo.app` endpoints. If you use a proxy or VPN, see [remote generation troubleshooting](/docs/red-team/troubleshooting/remote-generation/) for connectivity checks.

On-prem deployments use your organization's app, API, and authentication URLs. The scan runner must reach the target and the configured inference providers. Without a configured **Red Team Provider**, an on-prem deployment sends generation requests to Promptfoo-hosted inference by default and needs outbound access to `api.promptfoo.app`.

## Creating Targets

Targets are the applications, agents, or models you test. Team members can reuse a target across scans.

In **Targets**, create a target and configure its connection and response parsing. Describe what the application does, its rules, and which users should have access to which resources. These details guide test generation and grading.

### Accessing External Systems

For RAG applications and agents, describe the connected data sources and tools and their access restrictions. Include tool names and capabilities when using the [tool discovery plugin](/docs/red-team/plugins/tool-discovery/).

## Creating Plugin Collections

In **Plugin Collections**, create a collection to reuse a set of security tests, custom policies, and prompts across your team's scans.

## Configuring Scans

For on-prem deployments, [configure spend tracking by team](./teams.md#track-openai-spend-by-team-on-prem) to attribute generation and grading requests to the intended OpenAI API project. Target credentials are configured separately.

Navigation and button labels vary by release. In the scan template list, create a template or import an existing Promptfoo YAML configuration. Select plugins or a collection, choose [strategies](/docs/red-team/strategies/), and save the template.

## Running a Scan

Open the scan page and choose a target and a saved template. Check the inference providers and credentials for generation and grading. If the template is available across the organization and you run it against another team's target, look for the report under the **target's team**.

### Run on the server

On-prem, select **Run on Server** if the target supports it, then select **Run Red Team Scan**. Open the run in scan history to check progress, view logs, or open the report.

With permission to update jobs, open a running scan and select **Stop**. Choose **Cancel Scan** to stop without requesting a report, or **Publish Partial Report** to request a report from completed probes. The partial report option becomes available after at least one probe finishes.

For programmatic on-prem runs, see **Jobs** in the [API reference](/docs/api-reference/). Your API host serves the specification for your release at `/static/openapi.json`.

### Run locally

Authenticate to your deployment, then copy the generated command from **Run via CLI** and run it in your terminal. On deployments that use CLI execution only, the command appears directly on the scan page. See [CLI authentication](./authentication.md#authenticating-into-the-cli).

You can also export the YAML file and run `promptfoo redteam run -c promptfooconfig.yaml` using the exported filename. When sharing is enabled, open the report link in the terminal or find the results in the Enterprise UI.

## See Also

- [Findings and Reports](./findings.md)
- [Authentication](./authentication.md)
- [Service Accounts](./service-accounts.md)
