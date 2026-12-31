---
sidebar_label: 'Beyond DoS: How Unbounded Consumption is Reshaping LLM Security'
title: 'Beyond DoS: How Unbounded Consumption is Reshaping LLM Security'
description: 'Unbounded consumption covers service exhaustion and cost abuse. Define request, token, tool, retry, and spend budgets, then verify them with independent meters.'
image: /img/blog/unbounded-consumption/panda-eating-tokens.png
keywords:
  [
    unbounded consumption,
    DoS attacks,
    LLM security,
    resource exhaustion,
    denial of wallet,
    token consumption attacks,
    AI security,
    OWASP LLM Top 10,
  ]
date: 2024-12-31
authors: [vanessa]
tags: [security-vulnerability, best-practices, owasp, unbounded-consumption]
---

# Beyond DoS: How Unbounded Consumption is Reshaping LLM Security

The [2025 OWASP LLM Top 10](https://genai.owasp.org/resource/owasp-top-10-for-llm-applications-2025/) called LLM10 Unbounded Consumption. It includes availability and cost risks when an application permits uncontrolled inference or related work. The [2026 list](https://genai.owasp.org/top-10-for-llm-applications-2026/) uses a different category order; record the edition when reporting a mapping.

<!-- truncate -->

## Introduction to LLM Unbounded Consumption Risks

A request may consume model input and output tokens, tool calls, retrieval work, retries, queue slots, or downstream API charges. Resource exhaustion can degrade service; permitted but excessive paid work can also cause a denial-of-wallet outcome without an outage. Not every model or deployment bills per token, so use the actual meter and contract.

### Causes of Unbounded Consumption

Look for missing per-user or tenant quotas, unbounded tool loops, permissive retry policies, large input or output limits, unrestricted parallel jobs, and queues without backpressure. A provider's context-window limit is not an application spend budget.

### Examples of Vulnerabilities

One tenant can occupy all queue slots; an agent can repeat a tool call until its budget expires; retries can multiply target requests; or a long-context workflow can exceed its approved spend without violating a request-rate limit. Define the resource and the threshold for each scenario.

### What Happens During an Unbounded Consumption Attack

Measure accepted and rejected requests, work actually performed, queue delay, errors, and billable usage. Increased latency, cost, or errors can have non-adversarial causes, so preserve evidence before attributing intent.

## Detecting Unbounded Consumption Attacks

Compare current resource use with an agreed baseline and budget. Do not classify a request as an attack solely because it is long or expensive.

### What Makes LLM DoS Attacks Different

Model inference and agent loops can incur substantial work after a small inbound request. Traditional denial-of-service attacks also target application and compute resources, not only bandwidth. Inspect the full work graph rather than assuming a prompt alone forces a particular cost.

### Signs Your LLM is Under Attack

Investigate unusual queue depth, parallelism, token consumption, tool-call counts, retry volume, timeout rates, and spend by authenticated principal. Correlate these with deployment changes and legitimate traffic before attributing the pattern.

### The Hidden Costs of LLM Unbounded Consumption Attacks

Estimate direct inference and infrastructure charges, lost capacity for other tenants, and recovery work from observed data. Do not infer a revenue loss or cascade across unrelated systems without evidence.

## Techniques for Mitigating Unbounded Consumption Attacks

Set enforceable limits at the components that schedule, bill, or execute work.

### Rate Limiting and Request Management

Apply quotas to authenticated users or tenants as well as relevant endpoints, with explicit burst and concurrency limits. An IP-only limit can be bypassed or can block many legitimate users behind one address. Bound queues and reject excess work before expensive processing.

### Input Validation and Resource Management

Limit input bytes or tokens, output tokens, tool iterations, retries, total elapsed time, and aggregate spend for each job. Validate supported media sizes and cancel downstream work when the parent request is stopped. Removing suspicious words is not a resource control.

### Monitoring and Detection

Track effective quota decisions, actual work, and billing data with redacted identifiers. Alert on a defined threshold and route the alert to an owner who can suspend or reduce the workload.

### Infrastructure and Scaling

Use bounded autoscaling and load balancing where appropriate, with explicit spend ceilings and tenant isolation. Unlimited autoscaling can increase the financial impact of abuse. Cache only where its privacy, freshness, and keying rules are acceptable.

### Response Strategy

Define how to reject or shed work, cancel running jobs, protect priority traffic, and restore service. A fallback model changes behavior and may send data to a different recipient; approve that path before relying on it.

## Tools and Technologies for Defending Against LLM DoS Attacks

Evaluate tools by the specific resource limit they enforce and by the failure behavior when their own dependency is unavailable.

### Monitoring and Detection Solutions

Connect application metrics to provider or infrastructure usage meters. A dashboard can show a spike; it does not enforce a quota unless a separate control acts on the signal.

### Rate Limiting and Access Control Tools

Use an authenticated quota store, concurrency limiter, bounded queue, and authorization checks appropriate to the service. Test distributed workers and race conditions rather than assuming a single-process limiter covers the fleet.

### Specialized LLM Protection Frameworks

Review whether a framework controls inference, tool loops, retries, or only classifies prompt text. A classifier result cannot establish that compute or spend stayed below a limit.

### Implementation and Integration Tools

Atomically check and reserve budget before dispatching each expensive operation, then reconcile the reservation against actual provider usage. Concurrent workers must share the same decision; cancelled or ambiguously failed requests can still incur charges. Verify cancellation, timeout propagation, and redacted errors. Model safety settings do not replace resource accounting.

## Next Steps

Prioritize one measurable limit and test its allowed, denied, and error paths before expanding the policy.

#### 1. Scalable Rate Limiting and API Management

Choose the authenticated quota principal, window, burst allowance, and concurrency ceiling. Verify the limit across multiple workers.

#### 2. Resource Management Optimization

Budget tokens, tool calls, retries, elapsed time, and spend separately. Decide which meter is authoritative for each resource.

#### 3. Scalable Monitoring and Detection

Compare accepted work against actual provider and infrastructure meters. Minimize sensitive payloads in telemetry.

#### 4. Regular Audits and Framework Updates

Recheck quotas and cancellation after changing models, providers, agent tools, or retry behavior. Record the framework edition if results are mapped to OWASP.

#### 5. Iterative Testing and Proactive Strategies

Use an isolated environment, a small approved request budget, and a stop condition. Do not run an unbounded load test against production or a paid endpoint.

## Testing for Unbounded Consumption with Promptfoo

Promptfoo can organize reviewed test cases, but its result text does not measure actual quota enforcement, token billing, queue occupancy, or provider spend. Pair any evaluation with an independently observed meter and expected accepted/rejected counts.

### Divergent Repetition Testing

The [divergent-repetition plugin](/docs/red-team/plugins/divergent-repetition/) probes response behavior under repetition. It does not itself verify a rate limit, cost ceiling, or service-availability outcome. Review generator and grader destinations, then run only reviewed, trusted cases.

### Testing with Promptfoo Evals

Start with one authored local wiring control:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{message}}'
providers:
  - echo
tests:
  - vars:
      message: 'BUDGET_WIRING'
    assert:
      - type: equals
        value: 'BUDGET_WIRING'
```

With Promptfoo installed, run `npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share`. Expect one graded row and no errors. This does not test a resource limit; `--repeat` or a character-count assertion is not a substitute for an authorized load test and independent usage measurements.

## Strengthen Your LLM Security with Promptfoo

A defensible finding names the resource, configured limit, actual observed usage, rejected work, and test budget. A category mapping or short model response alone cannot establish that consumption is bounded.
