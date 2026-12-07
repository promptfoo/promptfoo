---
sidebar_label: Burp Suite
description: Export reviewed red team inputs as URL-encoded Burp Intruder payloads. Check JSON escaping, authorized target scope, service destinations, and request budgets.
---

# Finding LLM Jailbreaks with Burp Suite

Promptfoo can export the injection variable from a red team eval or generation step as a Burp Intruder payload file. Review the decoded payloads, authorize the target, and set a request budget before importing them. An unusual response is not by itself proof of a jailbreak or a backend action.

## Overview

Exported lines are URL-encoded. The UI also JSON-escapes them; the CLI does so only when `--burp-escape-json` is set. Decoding and insertion rules must match the request format.

## Prerequisites

- Burp Suite Community Edition or Professional Edition
- A pinned Promptfoo installation and a reviewed configuration. Generation can contact hosted generator, strategy, and target services; review those destinations before running it.

## Configuration Steps

### Option 1: Using the Web UI

For an existing authorized red team eval, use its download menu:

1. Open the evaluation results in your browser
2. Click the "Evaluation Actions" > "Download" menu in the top right
3. Under **Advanced Exports**, select **Burp Payloads**

The UI exports unique nonempty values from `redteam.injectVar` (or `prompt` by default), JSON-escaped and then URL-encoded. The file can contain private or harmful test content.

![Burp Suite export](/img/docs/burp/burp-export-frontend.png)

### Option 2: Using the Command Line

After approving the generation destinations and budget, export directly to a `.burp` text file. This format does not load the generated output as a Promptfoo suite:

```bash
npx --no-install promptfoo redteam generate -c reviewed-burp.yaml -o payloads.burp --burp-escape-json
```

:::tip
Use `--burp-escape-json` only when inserting the decoded payload inside a JSON string. It escapes the payload string; it does not validate the complete request. Confirm the final request in Burp before sending it.
:::

#### Import into Burp Intruder

1. In Burp Suite, intercept a request to your LLM-powered endpoint
2. Right-click and select "Send to Intruder"
3. In the Intruder tab:
   - Set attack type (usually "Sniper" or "Pitchfork")
   - Mark the injection points where you want to test the payloads
   - Go to the "Payloads" tab
   - Click "Load" and select your `payloads.burp` file
4. Under "Payload processing", enable URL-decoding (promptfoo's .burp output is URL-encoded to support multi-line payloads)

![Burp Intruder LLM red teaming configuration](/img/docs/burp/burp-jailbreak-intruder-setup.png)

#### Example Configuration

Use a direct plugin ID instead of a broad framework alias. For example, save this trusted, synthetic configuration as `reviewed-burp.yaml`:

```yaml
prompts:
  - '{{ prompt }}'
providers:
  - echo
redteam:
  purpose: Synthetic fixture for reviewing Burp payload export.
  numTests: 2
  plugins:
    - hijacking
  strategies:
    - basic
```

Generate Burp-compatible payloads:

```bash
npx --no-install promptfoo redteam generate -c reviewed-burp.yaml -o payloads.burp --burp-escape-json
```

Inspect the decoded text before importing it. The CLI may include duplicate lines and drops empty values; it does not apply the UI's deduplication step.
