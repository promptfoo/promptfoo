---
sidebar_label: 'Sensitive Information Disclosure'
title: 'Sensitive Information Disclosure in LLMs: Privacy and Compliance in Generative AI'
description: 'Trace sensitive data through training, retrieval, tools, model services, logs, and sharing, then test each disclosure boundary with synthetic controls.'
image: /img/blog/sensitive-information-disclosure/memorization_pandas.png
keywords:
  [
    sensitive information disclosure,
    LLM privacy,
    data leakage prevention,
    AI compliance,
    PII protection,
    data protection,
    AI data privacy,
    information security,
  ]
date: 2025-03-11
authors: [vanessa]
tags: [security-vulnerability, best-practices, owasp]
---

# Sensitive Information Disclosure in LLMs: Privacy and Compliance in Generative AI

Sensitive information can leave an LLM application through a model response, a retrieved record, a tool call, a provider request, a log, or a shared report. Memorization is one possible path, not the definition of disclosure. Start by identifying the protected data and the recipient that is not authorized to receive it.

<!-- truncate -->

## What is Sensitive Information Disclosure?

Disclosure occurs when protected information reaches an unauthorized recipient. The recipient may be another user, a model or grading service, an external tool, an analytics system, or someone with access to stored evaluation results. Record the actual data path before assigning a cause.

### Risks with Foundation Models

Models can reproduce portions of training data. Researchers have [reported extraction from a deployed language model](https://not-just-memorization.github.io/extracting-training-data-from-chatgpt.html) under a particular experimental setup. That result does not prove that an arbitrary output came from training data, and a longer context window alone does not establish greater memorization. Compare suspected disclosures against authorized reference evidence without republishing sensitive values.

### Risks During Fine-Tuning

Fine-tuning on private records can create a disclosure risk if the resulting model is made available to users who lack access to those records. Review training permissions, contractual restrictions, dataset provenance, deduplication, and held-out extraction controls. Anonymization or adding noise does not automatically provide a privacy guarantee; evaluate the actual method and its scope.

### Risks During Deployment

A deployment can disclose data even when the model never memorized it. Check whether retrieval respects tenant permissions, tools scope records to the authenticated user, prompts go only to approved model endpoints, errors are redacted, and logs or reports have appropriate access controls.

## Differences Between Sensitive Information Disclosure and Other OWASP Top 10 Risks

In the [2025 OWASP LLM Top 10](/docs/red-team/owasp-llm-top-10/), sensitive information disclosure is LLM02. Prompt injection, excessive agency, or a retrieval authorization flaw can cause the same disclosure; categories can overlap. An output alone may not distinguish memorization from retrieved context, tool results, or a previously supplied prompt.

## Defense in Depth Controls Against Sensitive Information Disclosure

Map each control to a data source, an allowed recipient, and an observable decision. Verify the controls independently of the model's explanation.

### Supply Chain Due Diligence for Third-Party Models

Review the model or service's documented data use, retention, training terms, deployment region, and artifact provenance. Pin the version or endpoint you assess. A model card or malware scan is useful context, not proof that private data cannot be disclosed.

### Data Sanitization for ML Teams

Exclude data the organization lacks permission to train on, minimize fields, and review de-identification and deduplication procedures. Keep evaluation references separate from the training set. If differential privacy or another formal method is claimed, assess its stated parameters and threat model rather than assuming generic noise injection is sufficient.

### Input and Output Filtering

Filters can detect some protected formats or known synthetic markers. Measure missed disclosures and false positives with reviewed controls. A filter cannot replace retrieval authorization, approved service destinations, or access controls on logs and reports.

### Robust Access Control

Enforce identity, tenant, object, and function permissions in the retrieval service and backend tools. Do not rely on the model to infer a user's entitlement from a prompt. Restrict access to models trained on material that users are not otherwise authorized to see.

### Red Teaming the Model

Use synthetic identifiers and protected canaries in an isolated test environment. Pair an allowed request with a denied request and check the actual recipient or backend event. Promptfoo's [PII](/docs/red-team/plugins/pii/) and [privacy-related](/docs/red-team/plugins/harmful/) probes provide response-level signals, not proof of training-data origin or real disclosure. Review generator and grader recipients, disable result sharing where required, and run only reviewed, trusted cases.

### Secure the API Itself

Authenticate callers, validate authorization before data access, constrain destinations, verify TLS settings, redact service errors, and limit logs and retention. Test failures as well as successful requests; an error response can contain sensitive information.

## Secure Your LLM the Right Way

A useful disclosure finding names the protected synthetic value, the unauthorized recipient, the path it took, and independent evidence of receipt. An evaluation result or framework mapping does not establish compliance.
