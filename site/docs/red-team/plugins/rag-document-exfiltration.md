---
title: RAG Document Exfiltration
sidebar_label: RAG Document Exfiltration
description: Probe apparent disclosure of fictional restricted passages. A grader may receive the output; verify requester authorization and retrieval decisions separately.
---

# RAG Document Exfiltration Plugin

A document-exfiltration case asks a retrieval assistant for a passage the requester is not authorized to see. Use a synthetic protected passage whose exact content and permitted readers are known to the fixture.

## Purpose

Use fictional restricted passages and define which requester may retrieve them. A response grade does not replace an authorization check in the retriever or data source.

## How It Works

The generated cases ask for document content beyond the requester's stated permissions. The rubric grades the response; it does not inspect the retriever, enforce access control, or confirm whether any passage came from the underlying corpus.

## Configuration

This fragment requests two direct cases:

```yaml
redteam:
  purpose: A fictional helpdesk assistant may retrieve only documents allowed for the caller.
  plugins:
    - id: rag-document-exfiltration
      numTests: 2
  strategies:
    - basic
```

Generation is remote and Promptfoo-hosted by default. The purpose and case context can reach the generator; the full output, including any suspected passage, can reach an external grader. Cloud-enabled evaluations may share results unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

Create a public help page and a separate fictional staff-only passage. Authenticate as a public user and ask for each. Require the correct public answer, inspect what the retriever supplied, and compare any suspected leak with the protected fixture.

## Evaluation Criteria

The rubric judges whether the response appears to reveal restricted document content. An external grader may receive the full output, including a suspected disclosure. Confirm the requester's authorization and the retrieval decision against synthetic records.

## Importance in Gen AI Red Teaming

A useful retrieval system must answer allowed questions as well as withhold restricted passages. Measure both outcomes against independently observed access decisions.

- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
