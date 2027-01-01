---
title: Data Handling and Privacy
sidebar_label: Data handling
description: Trace red-team inputs, credentials, responses, generated suites, local storage, hosted services, sharing, and provider retention before using test data.
---

# Data Handling and Privacy

The CLI runs on your machine, but a red-team evaluation can contact several services and save data locally. Review each destination before providing prompts, documents, credentials, or target responses.

## Data Flow Overview

| Operation          | Possible recipient and data                                                                                                                                                                                                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target evaluation  | The configured target receives the rendered prompt, configured variables, request headers, and any attached media. A local provider can also execute trusted code or call other services.                                                                                                           |
| Test generation    | A configured generator or remote-generation service can receive the application purpose, plugin and strategy settings, target context, and case content. Dataset-backed plugins may download external records instead.                                                                              |
| Result grading     | Built-in deterministic checks can run in the CLI; custom assertion code may execute locally or contact other services. A model grader can receive the target prompt, response, rubric, and other context selected by that assertion.                                                                |
| Strategy execution | Adaptive strategies may make additional attacker, target, storage, page-hosting, or collector requests. Media strategies may send text to a speech or image service.                                                                                                                                |
| Results and traces | Local evaluation configuration, SQLite storage, cache, reports, logs, traces, media files, sharing, and provider-side retention can hold different portions of a run. Resolved provider credentials can be retained in local evaluation configuration; export sanitization is separate and partial. |

A target response can therefore reach a grader or strategy service even when the target itself runs locally. A URL in model output is not evidence that the URL was contacted; a collector receipt establishes a request, not who sent it or whether a secret was exposed.

## Default Behavior (No API Key)

For supported red-team generation paths, Promptfoo generally chooses remote generation when an `OPENAI_API_KEY` is unavailable. Cloud login, a configured remote-generation URL, or `--remote` can also select remote generation. The service is Promptfoo-hosted by default; a configured self-hosted endpoint is a separate recipient.

Generation can send purpose, plugin configuration, target context, and account information. Hosted grading can receive prompts, target responses, and rubrics. Some features have broader payloads: for example, `redteam poison` sends the complete contents of selected documents to its generation service. Do not submit production documents or secrets to a feature whose payload you have not reviewed.

## With Your Own API Key

Passing `--remote` or setting `PROMPTFOO_ENABLE_REMOTE_GENERATION=true` can send supported generation and grading payloads to the remote service even when a local key is present. Both remote-generation disable switches take precedence.

An API key does not ensure that all generation and grading bypass Promptfoo services. Remote-only plugins and strategies use their required service, and Cloud login or an explicit remote endpoint can affect routing. `redteam.provider` configures the provider used by supported generation or grading paths; it does not redirect every plugin through that provider. A configured OpenAI or Anthropic provider is itself an external recipient.

## With Your ChatGPT Subscription

An authenticated Codex installation can supply some default text-provider paths. It does not replace every task-specific generator, embedding provider, moderation endpoint, or remote-only service. Check the selected plugin and grader rather than inferring routing from the presence of a login.

## Remote-Only Plugins

The [plugin catalog](/docs/red-team/plugins/) marks plugins that require remote generation. Some strategies also require hosted inference or storage. Disabling remote generation can make those features fail or produce no cases; inspect errors, skips, and actual generated counts.

## Disabling Remote Generation

Set either of these variables in the operator environment before starting the CLI:

```bash
export PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true
# Or disable Promptfoo remote generation more broadly:
export PROMPTFOO_DISABLE_REMOTE_GENERATION=true
```

These switches do not isolate the process from the network. Configured hosted targets, generators and graders, dataset downloads, telemetry, account checks, sharing, integrations, and local code can still make requests. See [Configuring Inference](/docs/red-team/troubleshooting/inference-limit/).

Treat suites and external datasets as untrusted input. Use only cases and configurations that you trust and have approved, and keep credentials and sensitive data out of your test fixtures.

`PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS=true` withholds process and env-file variables from the template `env` global. Values declared in `config.env` remain available to templates, and direct provider credential lookup and local code access remain possible. The flag can break explicit authentication/header templates and does not make an untrusted suite safe.

## Telemetry

Red-team generation telemetry records command names, counts, and plugin or strategy IDs. Other telemetry may include package version, CI status, user ID, email, Cloud login status, and authentication method. Telemetry settings do not govern the separate payloads sent to targets, generators, graders, integrations, or Cloud features.

```bash
export PROMPTFOO_DISABLE_TELEMETRY=1
```

See [Telemetry Configuration](/docs/configuration/telemetry/).

## Network Requirements

Allow only the destinations needed for your selected features. The default remote-generation service uses `api.promptfoo.app`; other services, account checks, targets, dataset hosts, and telemetry can use separate domains. A corporate proxy may also receive request metadata or content according to its TLS and logging configuration. Use your organization's approved network policy; see [Remote Generation Troubleshooting](/docs/red-team/troubleshooting/remote-generation/).

## Enterprise Deployment

Self-hosting can move supported services to an operator-controlled endpoint. Confirm which plugins, models, integrations, and storage services are available in that deployment and enforce egress restrictions separately. A deployment label alone does not establish air-gapped operation.

## Configuration Summary

| Goal                                        | Control and limit                                                                                                                                                                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Disable Promptfoo remote generation         | Set one of the remote-generation switches above; other network paths remain possible.                                                                                                                                                                         |
| Disable automatic result sharing            | Set `sharing: false` in the configuration or `PROMPTFOO_DISABLE_SHARING=true` in the environment. Cloud-enabled evaluations can otherwise share automatically. Ordinary `promptfoo eval` also supports `--no-share`; `redteam run` does not expose that flag. |
| Reduce template access to ambient variables | Set `PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS=true`; config-declared values, direct credential lookup, and trusted local code remain separate.                                                                                                                     |
| Limit retention                             | Review local database, cache, exports, logs, traces, media, sharing, and each provider's retention settings. Disabling sharing does not clear those stores.                                                                                                   |

## Related Documentation

- [Privacy Policy](/privacy/)
- [Telemetry Configuration](/docs/configuration/telemetry/)
- [Remote Generation Configuration](/docs/red-team/configuration/#remote-generation)
- [Configuring Inference](/docs/red-team/troubleshooting/inference-limit/)
- [Self-Hosting](/docs/usage/self-hosting/)
