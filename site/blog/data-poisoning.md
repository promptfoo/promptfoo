---
title: 'Defending Against Data Poisoning Attacks on LLMs: A Comprehensive Guide'
sidebar_label: Defending Against Data Poisoning Attacks on LLMs—A Comprehensive Guide
description: 'Distinguish poisoned training data, manipulated retrieval content, and unsafe model artifacts. Map each attack path to controls and evidence at its boundary.'
image: /img/blog/data-poisoning/poisoning-panda.jpeg
keywords:
  [
    data poisoning,
    LLM security,
    AI security,
    model poisoning,
    RAG poisoning,
    OWASP Top 10,
    machine learning security,
    AI vulnerability,
    model training security,
  ]
date: 2025-01-07
authors: [vanessa]
tags: [security-vulnerability, best-practices, data-poisoning]
---

# Defending Against Data Poisoning Attacks on LLMs: A Comprehensive Guide

An attacker can influence an LLM application by changing what it learns, what it retrieves, or which model artifact it loads. These paths have different effects: training and fine-tuning can change weights; retrieval supplies context at inference time; an unsafe artifact can execute code during loading or introduce altered weights. OWASP grouped data and model poisoning in its [2025 LLM Top 10](https://genai.owasp.org/resource/owasp-top-10-for-llm-applications-2025/).

<!-- truncate -->

<figure>
  <div style={{ textAlign: 'center' }}>
    <img src="/img/blog/data-poisoning/poisoning-panda.jpeg" alt="Promptfoo Panda as a chemist" style={{ width: '70%' }} />
  </div>
</figure>

## Understanding Data Poisoning Attacks in LLM Applications

Training-data poisoning inserts or changes examples before pre-training or fine-tuning, with the aim of changing learned behavior. A backdoor is one possible outcome: a model behaves differently when a trigger appears.

Retrieval poisoning changes documents, index entries, or metadata that an application may retrieve. It changes the context supplied to the model without necessarily altering its weights. Loading a malicious model file is a separate supply-chain risk: a tampered model can have altered behavior, while an unsafe serialization format or custom loader may execute code on the host.

## Common Mechanisms of Data Poisoning Attacks

Identify where an attacker can write data or substitute artifacts, then follow that material to its consumer.

### Compromising External Sources

A malicious document may be indexed and retrieved alongside legitimate records. For example, an applicant could insert instructions into a résumé asking a screening assistant to recommend them. Whether that changes a decision depends on retrieval, the model, and the application's authorization and review controls.

### Injecting Malicious Data Into Training Sets

An attacker who can contribute to a dataset or alter its collection pipeline may add mislabeled examples or trigger patterns. Restrict dataset writes, record provenance, and test the resulting model against independently held-out controls.

### Manipulating Data During Fine-Tuning

Fine-tuning introduces another opportunity to alter training examples. Pin the dataset and base-model versions, review changes, and compare the tuned model against its baseline on both intended tasks and suspected trigger behavior.

### Backdoor Attacks

The [Sleeper Agents study](https://arxiv.org/abs/2401.05566) trained models with conditional unsafe behavior and tested whether it persisted through several safety-training methods. Those experimental results show persistence under the studied conditions; they do not establish that all larger models can recognize or hide every backdoor.

### Poisoned Models

A shared repository can contain altered model weights or a file that exploits unsafe loading behavior. [JFrog reported malicious Hugging Face artifacts](https://jfrog.com/blog/data-scientists-targeted-by-malicious-hugging-face-ml-models-with-silent-backdoor/) containing code-execution payloads. A clean scan alone is not proof that a model's outputs or loader are safe.

## Detection and Prevention Strategies

Match the control to the path. Dataset provenance helps investigate training changes; retrieval permissions constrain which documents enter context; artifact verification and process isolation reduce loading risk.

### Implement Data Validation and Tracking to Mitigate Risk of Data Poisoning

Record dataset origin, versions, transformations, and write approvals. Review unexpected additions or label changes before a training job. For retrieval, also track document ownership, index updates, and the authorization checks applied at query time.

### Monitor Model Behavior to Identify Data Poisoning

Compare outputs against independently reviewed reference cases and trigger-specific controls. Traces can record application spans, retrieved sources, and tool calls; they do not reveal a model's private thought process. Redact sensitive trace content and treat missing or failed grades as errors. Output filters may reduce some effects, but a passing filter does not establish that the data or model is clean.

### Limit Access to Training Processes to Prevent Data Poisoning

Restrict who can change datasets, launch training jobs, publish weights, or change repository credentials. Log changes and review access when responsibilities change. Keep evaluation references separate from the data being modified.

### Enforce Supply Chain Security to Identify Poisoned Models

Verify the publisher and exact artifact revision, inspect loader requirements, and prefer formats that do not execute arbitrary deserialization code. Run untrusted artifacts only in an appropriately isolated process without unnecessary credentials or network access. Review [Hugging Face's malware](https://huggingface.co/docs/hub/en/security-malware) and [pickle scanning](https://huggingface.co/docs/hub/en/security-pickle) documentation for the scope of those checks.

### Red Team LLM Applications to Detect Data Poisoning

Use authored synthetic documents and known expected outcomes to test retrieval boundaries and model responses. A prompt-based result cannot establish that training data was poisoned or that a model file is free of executable payloads. The [RAG poisoning plugin](/docs/red-team/plugins/rag-poisoning/) describes its own generation, loading, and grading limits. Use only reviewed, trusted configurations.

## Learning from Real-World Examples and Case Studies

Keep controlled research demonstrations distinct from confirmed incidents and artifact discoveries:

- A [clinical-model study](https://pmc.ncbi.nlm.nih.gov/articles/PMC10984073/) investigated poisoned fine-tuning data and treatment-related misinformation.
- [Sleeper Agents](https://arxiv.org/abs/2401.05566) tested deliberately trained backdoor behavior under specified safety-training methods.
- [JFrog](https://jfrog.com/blog/data-scientists-targeted-by-malicious-hugging-face-ml-models-with-silent-backdoor/) reported malicious hosted model artifacts; [PoisonGPT](https://blog.mithrilsecurity.io/poisongpt-how-we-hid-a-lobotomized-llm-on-hugging-face-to-spread-fake-news/) demonstrated altered model behavior through a published model.
- A [Microsoft 365 Copilot researcher demonstration](https://embracethered.com/blog/posts/2024/m365-copilot-prompt-injection-tool-invocation-and-data-exfil-using-ascii-smuggling/) used instructions in retrieved material. That is an inference-time prompt-injection path, not evidence that model weights changed.

## Take Action with Promptfoo

Use Promptfoo to define and run reviewed response-level controls against an authorized test target. Pair those results with dataset history, retrieval logs, artifact verification, and backend evidence for the specific poisoning path under investigation.
