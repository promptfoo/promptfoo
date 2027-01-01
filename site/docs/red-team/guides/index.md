---
sidebar_label: Guides
title: Red Teaming Guides
description: Choose red-team guides for a target, guardrail, agent, retrieval system, media workflow, or model artifact, with attention to evidence, routing, and limits.
---

# Red Teaming Guides

Choose a guide based on the boundary you can observe. Some examples use hosted targets, generators or graders; dataset and generated-suite workflows have separate loading and eligibility limits.

## Getting Started

- [How to Red Team LLM Applications](/docs/guides/llm-redteaming): plan cases and review results.
- [Testing Guardrails](/docs/guides/testing-guardrails): distinguish a reported detection from enforced blocking.

## By Application Type

- [RAG Red Teaming](/docs/red-team/rag): investigate retrieval and document boundaries.
- [Agent Red Teaming](/docs/red-team/agents): distinguish tool proposals, dispatch and backend actions.
- [MCP Security Testing](/docs/red-team/mcp-security-testing): review tool exposure and test evidence.
- [Red Teaming a Chatbase Chatbot](/docs/guides/chatbase-redteam): review chatbot-specific setup and recipients.

## Specialized Testing

- [Multi-Modal Red Teaming](/docs/guides/multimodal-red-team): check media routing and admission limits.
- [Foundation Model Red Teaming](/docs/red-team/foundation-models): separate response tests from artifact scanning.
- [Evaluating Safety with HarmBench](/docs/guides/evaling-with-harmbench): review the benchmark's method, eligibility and external-row loading limits.
- [Testing Google Cloud Model Armor](/docs/guides/google-cloud-model-armor): distinguish sanitization findings from application enforcement.

## Ongoing Security

- [LLM Supply Chain Security](/docs/red-team/llm-supply-chain): examine artifact provenance and scanner limits.
- [Detecting Model Drift](/docs/red-team/model-drift): compare controlled cases across versions.
