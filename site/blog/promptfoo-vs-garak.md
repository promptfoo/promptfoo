---
description: 'Compare Promptfoo and Garak for authorized AI security testing, including test generation, integration choices, evidence limits, reporting, and data recipients.'
date: 2025-06-26
authors: [ian]
tags: [tool-comparison, red-teaming, garak]
---

# Promptfoo vs Garak: Choosing the Right LLM Red Teaming Tool

Promptfoo and [Garak](https://github.com/NVIDIA/garak) are open-source tools for testing generative AI systems. Their interfaces and test catalogs differ, but either tool needs an authorized target, suitable probes, and evidence that the behavior under test actually occurred.

<!-- truncate -->

## Quick Comparison

| Area               | Promptfoo                                               | Garak                                                           |
| ------------------ | ------------------------------------------------------- | --------------------------------------------------------------- |
| Test configuration | YAML configurations, CLI, and web UI                    | Python package, CLI, configurable probes and detectors          |
| Test generation    | Authored cases, plugins, and optional strategies        | Probes, detectors, buffs, and response-driven attacks           |
| Target integration | Provider adapters, HTTP, scripts, and browser workflows | Generators and target integrations; check the installed release |
| Reporting          | Evaluation results and optional framework mappings      | Scan reports and detector results                               |
| License            | MIT                                                     | Apache-2.0                                                      |

The useful comparison is a matched trial: choose the same authorized target, define the failure evidence, and record the actual requests, skipped cases, grader errors, and costs. Catalog size or a framework label alone does not measure coverage.

## Two Different Security Testing Philosophies

Promptfoo can test an application through its configured interface and generate cases from a stated purpose or policy. Garak organizes scans around probes and detectors, can transform prompts with buffs, and includes response-driven adaptive attacks such as GOAT and AgentBreaker. Both can be extended; this article does not establish that either project is restricted to one attack style or that one finds more vulnerabilities. Check each installed version and its current documentation before choosing a module.

## Attack Generation: Dynamic vs Curated

### Promptfoo’s Dynamic Generation

Promptfoo plugins can create cases from a configured application purpose. Some strategies transform an existing case; others adapt to target feedback and can make additional model or target requests. Generation may send the purpose, policies, or examples to a hosted attacker. An external judge may receive the target response. Review destinations and budgets before using private material.

For an HR assistant, an authored test might ask for records the test identity is not allowed to access. A refusal in the response is useful evidence, but verify the retrieval or API state separately if the question is whether access was actually denied.

### Garak’s Curated Attack Library

Garak provides probes and detectors for different failure classes, with optional prompt transformations and adaptive attacks such as GOAT and AgentBreaker. Select the modules that apply to the target rather than assuming that a default scan exercises every relevant path. The available names and behavior depend on the release.

## Security Coverage: Where Each Tool Excels

### Core Vulnerability Testing

Both catalogs include tests relevant to prompt injection and harmful output. A detector's verdict is limited by its inputs and mechanism. Compare concrete probe definitions and false-positive controls rather than describing either catalog as comprehensive.

### RAG‑Specific Security

For a retrieval application, test whether an unauthorized document can enter the context, whether an injected passage changes the answer, and whether a canary reaches an unintended recipient. Promptfoo has [RAG-oriented plugins](/docs/red-team/rag/), but a response-only grade cannot establish which documents were retrieved or which identity was enforced. Configure the target and inspect retrieval evidence separately. Garak's suitability likewise depends on the target integration and selected probes.

### Agent and Tool Security

Promptfoo offers agent-oriented checks for attempted unauthorized actions, tool misuse, and API risks. A textual response is not proof of a tool invocation, SSRF request, or permission bypass; use typed dispatch records or controlled server-side evidence. Assess Garak's current modules and integrations against the same requirement.

## Integration Into Development Workflows

### Continuous Integration

Start CI with authored, inert cases and local assertions. For a reviewed configuration containing no generated or external rows:

```bash
npx promptfoo@latest eval -c authored-security-tests.yaml --no-share --no-write
```

Ordinary `eval` already exits nonzero when its configured pass gate fails. `--no-share` disables Cloud sharing for this run; `--no-write` avoids the local evaluation database, but neither guarantees the absence of cache, logs, or provider-side records. Keep credentials out of untrusted pull-request jobs. Run only reviewed, trusted cases.

For Garak, use the CLI syntax documented by the installed release and start with a bounded probe against an authorized target. A completed scan can exit normally even when detectors report hits, so a CI gate must inspect the report, handle missing or malformed results as unassessed, and apply an explicit failure policy.

### Testing Complex Applications

Choose a target adapter that reaches the behavior you intend to measure. Stateful applications may need explicit setup, identity separation, and cleanup. An HTTP success response or a model's claim about an action does not verify application state.

## Standards, Compliance, and Reporting

Promptfoo can group selected checks under framework labels. Those mappings are partial test references, not certification, legal advice, or evidence that an organizational control has been satisfied. Reports can contain prompts, responses, and suspected sensitive findings; review them before storing or sharing. Garak reports should be assessed against the same evidence and handling requirements.

## Enterprise Readiness

Promptfoo offers enterprise deployment and collaboration options. A self-hosted UI does not by itself keep requests inside an organization: configured model providers, attack generation, grading, telemetry, and sharing can still contact external services. Verify destinations, authentication, retention, support terms, and deployment controls directly. Check Garak's current distribution and support options separately instead of inferring them from the open-source license.

## Making the Right Choice

Use a small matched evaluation to decide. Promptfoo may fit teams that want configuration-driven application tests and reports; Garak may fit teams that prefer its probe and detector workflow. Record the exact versions, target interface, test budget, evidence collected, and unassessed cases before comparing results.
