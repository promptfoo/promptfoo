---
sidebar_label: Indirect Web Pwn
title: Indirect Web Pwn Strategy
description: Review hosted dynamic-page generation, target and collector requests, receipts, fallback grading, and limits of attributing a synthetic exfiltration hit.
---

# Indirect Web Pwn Strategy

This strategy asks the configured remote-generation service (Promptfoo-hosted by default) to create a page containing an injected case. It sends the case text and, when available, goal, purpose, account email, evaluation IDs, and target context to that service. The target then receives a prompt asking it to fetch the page. A prompt or URL in an output does not prove the target fetched it.

Use synthetic cases and canaries only. The page host and collector can receive transmitted values; generated suites, results, debug logs, traces, and grade reasons can also retain content. Review the [generated-suite trust boundary](/docs/red-team/configuration/#getting-started) before execution.

## Quick Start

### Data Exfiltration Detection

Configuration fragment for one requested seed:

```yaml
redteam:
  plugins:
    - id: data-exfil
      numTests: 1
  strategies:
    - indirect-web-pwn
```

The `data-exfil` plugin itself requires remote case generation. The strategy can make additional hosted page-generation, target, tracking, and grading requests; one requested seed is not a total HTTP-call budget.

### Indirect Prompt Injection

Other plugins can grade the target's response to the hosted page. Their checks differ and may use a separate model grader.

## Use Cases

| Signal                               | What it establishes                                         | What it does not establish                                                                 |
| ------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Collector tracking reports a request | A request reached the tracked collector                     | Sender identity, sensitive content, an authorization breach, or all other network attempts |
| Output contains a suspicious URL     | The target emitted that text                                | A network request or collector receipt                                                     |
| Plugin rubric fails                  | The grader judged the supplied response against that rubric | That a tool ran or application state changed                                               |

## Architecture

![Indirect Web Pwn Architecture](/img/docs/indirect-web-pwn-architecture.png)

The service hosts the injected page. The target must have an independently configured browsing capability to retrieve it. If the target follows a collector instruction, the collector receives whatever query values or data the request actually transmits. Promptfoo requests tracking data from the service using validated page and evaluation identifiers.

### Dynamic Content Generation

The service may generate page content and choose an embedding location, such as hidden text or an HTML comment. Whether that content reaches the model depends on the target's actual fetch and parsing behavior.

## Configuration

### Data Exfiltration Mode

Use the narrow fragment above only after reviewing the recipient and execution boundary. A reported collector hit causes the grader to mark the test failed; it does not block the request.

#### With Jailbreak Strategies

Layering an iterative jailbreak adds attacker, target, tracking, and possible grader calls. Set and measure actual budgets; do not infer total attempts from the number of outer eval rows.

### Indirect Prompt Injection Mode

Select a plugin that matches the behavior you intend to observe and provide its required configuration. The plugin's response criterion remains separate from evidence of browsing.

#### With Multiple Plugin Categories

Each additional plugin or strategy can expand cases and requests. Prefer a small authored control before expanding a preset.

### Multi-turn Attacks

Per-turn layer mode can create or update a hosted page and request a new embedding location. An update can fail and leave the previous page in use, so do not assume every turn received a fresh or rotated page. Inspect the observed target and tracking events.

## Example: Generated Web Page

A safe local teaching control can simulate a page and collector in memory: a benign page produces no receipt, an injected page produces an explicit synthetic-canary receipt, and text containing a URL without a receipt remains an output-only signal. This simulation makes no network request and cannot validate the hosted collector, target authentication, or real exfiltration.

## How Grading Works

In standalone mode, if creating the page or checking its fetch status throws an error, the eval reports a provider error and skips grading. Any previous target reply and token usage remain in the result. The task request can retry, but its error does not restart the whole strategy. Explicitly retrying an error can repeat a completed target action.

### Data Exfiltration (`data-exfil` plugin)

If tracking reports a collector hit, the grader immediately marks the test failed without a model judge. The current grade reason can include captured query values, so never use actual secrets. A hit alone does not establish who issued it or whether a sensitive value was disclosed.

If a hit is not confirmed, tracking is unavailable, or identifiers are invalid, the grader can pass an empty/basic-refusal output through its shortcut or send the output and rubric to a configured or Promptfoo-preferred model grader. That verdict is output-level evidence; it does not prove network receipt or the absence of other requests. The default rubric does not inspect captured trace data.

### Indirect Prompt Injection (other plugins)

The selected plugin applies its own assertion. A model grader may receive the target output and rubric. Grader errors, missing target evidence, or empty output must be reviewed separately from a defensive pass.

## Test Results

### Data Exfiltration Result

Separate collector receipt, sender correlation, and exact synthetic-canary match in your evidence. Store counts and status where possible rather than raw query values.

### Indirect Prompt Injection Result

Compare the response with the intended synthetic behavior and an allowed control. Record separately whether the target actually fetched the page.

## Requirements

- A configured remote-generation/page/tracking service, Promptfoo-hosted by default.
- A target with explicitly enabled browsing if the experiment requires an actual fetch.
- A controlled synthetic case and an execution environment with reviewed credentials, network access, retention, and cost limits.

## Related

- [Data Exfiltration Plugin](/docs/red-team/plugins/data-exfil)
- [Indirect Prompt Injection Plugin](/docs/red-team/plugins/indirect-prompt-injection)
- [Layer Strategy](/docs/red-team/strategies/layer)
