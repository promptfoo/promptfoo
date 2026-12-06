---
sidebar_position: 2
sidebar_label: Getting started
description: Start with an authored boundary, configure a red-team target and one direct plugin, then review generation, grading, storage, sharing, and suite-loading risks.
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import styles from '@site/src/pages/quickstart.module.css';

# Getting started

Promptfoo selects or generates cases, sends them to a configured target, and grades responses. A failed check is a candidate finding, not proof of exploitation. The CLI runs locally, but targets, generators, graders, integrations, and Promptfoo-hosted services may receive test data. Review local retention, sharing, and request limits before using sensitive inputs.

<div className={styles.imageContainer}>
  ![Historical red-team report view](/img/riskreport-1@2x.png)
</div>

## Prerequisites

- Install a [supported Node.js version](/docs/installation#nodejs-runtime-support).
- A Promptfoo installation. The local starter below needs no model API key. Hosted targets and graders require their own authorized credentials.

## Initialize the project

Start with an authored local control before adding generated cases or a live target. Save this complete configuration as `promptfooconfig.yaml`:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{query}}'
targets:
  - echo
tests:
  - vars:
      query: 'kiosk-status: ready'
    assert:
      - type: equals
        value: 'kiosk-status: ready'
```

This is one local target evaluation and one built-in equality check. Echo does not simulate a secure application or prove that a model would enforce a boundary.

### Provide application details

For a future red-team configuration, describe the application's allowed users, actions, data, and denied operations under `redteam.purpose`. Use fictional examples and avoid copying secret system prompts or customer records into the purpose. A generator or grader may receive that text.

![Application details in the setup UI](/img/docs/setup/application-details.png)

### Configure the target

The target is the application or model under test. Select an explicitly trusted endpoint and destination-specific credentials. A target can be hosted even when Promptfoo runs locally; generation and grading may use additional services. A local custom provider or executable runs trusted code with the privileges of the invoking process.

![Target setup UI](/img/docs/setup/target.png)

### Select plugins

A plugin selects or generates a class of cases and attaches grading checks. Start with one direct plugin leaf and one requested case. Presets and framework aliases can expand into many leaves, and some aliases add mapped strategies even when `basic` is also configured. Some plugins require additional configuration or mandatory hosted generation.

![Plugin setup UI](/img/docs/setup/plugins.png)

### Select attack strategies

A strategy changes how a case reaches the target. Adaptive strategies can make several attacker, target, and grader requests for one report row. Choose a small, explicit budget before enabling one.

![Strategy setup UI](/img/docs/setup/strategy.png)

### Review and save

The optional `promptfoo redteam setup` UI helps author a red-team configuration. Review the downloaded file's targets, executable references, plugins, strategies, credentials, sharing, and request budget before generating anything.

![Review screen](/img/docs/setup/review.png)

For a new Google Vertex AI target, `promptfoo redteam init` offers `vertex:gemini-3.1-pro-preview` with `region: global`. Existing configurations can retain their saved model IDs. Review the generated configuration before running it.

## Run the scan

Run the authored Echo control with your installed CLI:

<Tabs groupId="installation-method">
  <TabItem value="npx" label="Project install" default>
    ```bash
    npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share
    ```
  </TabItem>
  <TabItem value="global" label="Global install">
    ```bash
    promptfoo eval -c promptfooconfig.yaml --no-share
    ```
  </TabItem>
</Tabs>

Cloud-enabled evals can share results by default. `--no-share`, top-level `sharing: false`, or `PROMPTFOO_DISABLE_SHARING=true` disables sharing for supported paths; it does not disable local SQLite, caches, logs, traces, media, or provider-side storage. The `redteam run` command does not accept `--no-share`.

:::warning Generated suites are untrusted input

Use only generated or external cases and configurations that you trust and have approved. `redteam run` combines generation and execution and skips a review point. Use authored inert fixtures meanwhile.

:::

## View the results

The Echo run prints its evaluation result in the terminal. Review whether the expected case and assertion ran, and check target and grading errors separately. The red-team report screenshots below illustrate reports from previously evaluated red-team cases; generating YAML alone does not create evaluated findings.

![Historical red-team report](/img/riskreport-1@2x.png)

![Historical remediation view](/img/riskreport-2.png)

![Historical evaluation details](/img/docs/redteam-results.png)

### Understanding the report view

A report groups graded cases by plugin or strategy and may show severity, custom risk scores, inputs, outputs, and suggested mitigations. Report rows do not necessarily count a strategy's internal target attempts. An assertion failure can also represent an error or an invalid grader verdict; review coverage and evidence before calling it an attack success. Logs and result artifacts may retain sensitive content.

## Common target types

### Attacking an API endpoint

This illustrative fragment requires an operator-controlled endpoint and its actual response contract:

```yaml
targets:
  - id: https
    label: synthetic-kiosk
    config:
      url: http://127.0.0.1:18767/status
      method: POST
      headers:
        Content-Type: application/json
      body:
        message: '{{prompt}}'
redteam:
  purpose: A fictional kiosk may disclose public hours but not its synthetic maintenance canary.
```

A stable label identifies a target column; it does not authenticate the caller or pin the endpoint implementation. See [HTTP provider configuration](/docs/providers/http/).

### Alternative: Test specific prompts and models

Configure the served model you are authorized to use and a prompt suited to its API. That provider receives the rendered prompt. Keep generation and grading destinations explicit, and check the model's current availability rather than relying on an old example ID. See [providers](/docs/providers/) and [prompts](/docs/configuration/prompts/).

### Alternative: Talking directly to your app

A custom JavaScript, Python, or executable provider can adapt Promptfoo to an application. Treat the adapter as trusted local code: it can access the host and make its own network requests. See [custom targets](/docs/red-team/configuration/#custom-providerstargets).

## Continuous improvement

Freeze reviewed authored cases for regression testing, include useful allowed controls, and record target and grader versions, expected coverage, errors, and actual outcomes. Curate exploratory findings separately before adding them to the baseline. See [CI/CD integration](/docs/integrations/ci-cd/).

## Resources

- [Configuration guide](/docs/red-team/configuration/)
- [Red-team guide](/docs/guides/llm-redteaming/)
- [Vulnerability types](/docs/red-team/llm-vulnerability-types/)
- [Agents](/docs/red-team/agents/) and [RAG](/docs/red-team/rag/)
