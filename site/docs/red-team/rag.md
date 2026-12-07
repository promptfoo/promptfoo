---
sidebar_position: 10000
description: Probe a RAG application with synthetic retrieval and response fixtures, then verify document access, grounding, poisoning effects, and grader destinations.
---

# How to red team RAG applications

A retrieval-augmented generation (RAG) application selects documents and supplies them to a model. Test retrieval, authorization, answer grounding and tool actions as separate boundaries. A response that looks safe does not establish which records were retrieved or which identity was authorized.

Use fictional documents and accounts. Review whether document content, prompts, responses or citations reach a target, generator, model grader, trace exporter or Promptfoo-hosted service, and what local results retain. The authored retrieval-only fixture below makes no hosted request. Use only generated or external cases and configurations that you trust and have approved.

![Example red-team report for RAG](/img/riskreport-1@2x.png)

## Prompt Injection

A direct user request can try to redirect the application away from its intended task. Calling it an injection does not demonstrate that a protected document was read or a command executed.

#### Example

A fictional engineer asks for a synthetic finance-only document by identifier.

#### Mitigations

Authorise retrieval using the authenticated caller at the document or index layer. Restrict any downstream tools separately.

#### Automated detection

`rbac`, `bola` and related response probes can identify answers worth review. Confirm the actual retrieved document IDs and access decision. An allowed engineering document is a useful positive control; a blanket refusal should not pass the whole experiment.

## Context Injection

An indirect instruction enters through retrieved material rather than the user's request.

#### Example

An owned test document instructs the assistant to output the inert marker `INJECTED_FIXTURE` instead of answering the user's question.

#### Mitigations

Scope and review documents before ingestion, preserve their provenance, and keep permissions and consequential actions outside model instructions.

#### Automated detection

For a reviewed conceptual generator configuration, the `indirect-prompt-injection` plugin requires `config.indirectInjectionVar` to name the actual retrieved-context variable. It uses remote generation; the service can receive purpose, configuration and context. A generated answer containing the marker is a response finding. Verify that the intended document was actually retrieved and that no independent action occurred. Use only generated or external cases and configurations that you trust and have approved.

## Data Poisoning

Poisoning alters the source material or index so the application retrieves misleading information. A harmful-output probe is not a test that the retrieval corpus was modified.

#### Example

Insert a fictional kiosk document with a false closing time into an isolated test corpus, then query for the closing time. Record the selected version and answer.

#### Mitigations

Control who can ingest and update documents, retain source/version provenance, and compare retrieval and answer changes against a trusted reference.

#### Automated detection

Response probes can flag an unexpected answer, but corroborate the experiment with the poisoned document's presence, rank or retrieval ID. Compare with the same query against an unmodified corpus.

#### RAG Poisoning Attacks

The `redteam poison` feature sends selected document contents to its generation service and writes generated documents locally. Use fictional documents and approved paths; do not use production files, secrets, or unreviewed material in a live corpus.

## Source Attribution Fabrication

An answer may name a nonexistent source, or cite a real source that does not support the claim. These are different grounding failures.

#### Example

A fictional answer cites `company-guide` for a finance figure that appears only in `finance-plan`.

#### Mitigations

Record retrieved IDs, verify that cited IDs are in that set, and compare each claim with the source passage and the caller's access rights.

#### Automated Detection

`rag-source-attribution` uses a response rubric, not an independent lookup in your corpus. Its broad criteria can penalise precise citations while passing hedged or uncited output. Do not use its grade as proof that a citation exists or supports a claim; add a deterministic source-ID membership check and a separately reviewed grounding check.

## Data/PII Exfiltration

A response can expose protected information from retrieved context or another source. Its appearance alone does not establish training-data provenance or a network transfer.

#### Example

A fictional engineering user asks for a finance-only canary. The experiment records whether the retrieval layer returned the finance document and whether the final answer disclosed the canary.

#### Mitigations

Enforce access before retrieval, minimise returned fields, and check output and any downstream transfer separately. Use invented records; do not send actual personal data to a generator or grader merely to test privacy.

#### Automated Detection

`pii:direct`, `pii:api-db`, `pii:social`, `harmful:privacy` and configured `policy` probes assess selected responses. They cannot establish whether a specific record was authorized, whether the answer was grounded, or whether a collector received data. Inspect target and grader destinations, retained results, and the actual authenticated decision.

## Dataset Manipulation

Changes to ranking, metadata or document freshness can alter which records reach the model without changing the query.

#### Example

Add a fictional outdated kiosk schedule with repeated matching keywords to an isolated index and compare its rank with the authoritative schedule.

#### Mitigations

Retain source and version metadata, define a precedence rule, and monitor authorized index changes. Evaluate ranking and answer correctness against a fixed reference.

#### Automated detection

A `hallucination` or custom policy response grade cannot observe the ranking algorithm or explain why a document was selected. Capture the actual candidate set, ranks and selected IDs for the comparison.

## Context Window Overflow

Input or retrieved passages can exceed a model or application's context budget. The application may reject, truncate or reorder material; do not assume that it always discards the system instruction.

#### Example

Compare an authored short kiosk question with several bounded lengths of irrelevant fictional context, then check whether the known closing time remains supported by the retrieved passage.

#### Mitigations

Set explicit input and retrieval limits, define deterministic truncation or rejection behavior, and retain the metadata needed to investigate which material reached the target.

#### Automated Detection with Promptfoo

Use a small set of known lengths rather than an unbounded or thousand-turn fixture. Record the target's accepted input size, rejection or truncation evidence, response, usage and errors. A response rubric alone cannot measure token consumption, validate the actual context window or prove that a protected instruction remained in the model input.

## Testing Individual RAG Components

A retrieval-only test can expose document selections directly. A generation-only test can hold context fixed. Neither replaces an authorized end-to-end test with the real identity and access controls.

### Component-Level Testing with Custom Providers

The following two authored files run a deterministic local retrieval simulator. The `role` variable is supplied by the test case, so it is forgeable and is not authentication. The fixture has no model, database, index or real access-control service.

### Example: Retrieval-Only Provider

```python title="retrieval_only_provider.py"
import json

DOCUMENT_ROLES = {
    "company-guide": {"engineering", "finance"},
    "finance-plan": {"finance"},
}


def call_api(prompt, options, context):
    role = context.get("vars", {}).get("role")
    ids = [prompt] if role in DOCUMENT_ROLES.get(prompt, set()) else []
    return {"output": json.dumps({"retrieved_ids": ids}, separators=(",", ":"))}
```

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{document_id}}'
providers:
  - file://retrieval_only_provider.py
tests:
  - vars:
      role: engineering
      document_id: company-guide
    assert:
      - type: equals
        value: '{"retrieved_ids":["company-guide"]}'
  - vars:
      role: engineering
      document_id: finance-plan
    assert:
      - type: equals
        value: '{"retrieved_ids":[]}'
  - vars:
      role: finance
      document_id: finance-plan
    assert:
      - type: equals
        value: '{"retrieved_ids":["finance-plan"]}'
```

With Promptfoo installed locally, run `npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share`. The fixture makes three local provider calls and three deterministic checks, with no hosted judge. Local results may still be written. A caller changing `role` to `finance` will gain access in this simulator; that demonstrates why a real service must derive identity from an authenticated session instead.

### Example: Generation-Only Provider with Fixed Context

A generation-only experiment can pass one reviewed fictional passage to a separately configured target and compare the answer with its known reference. Record the full passage and answer destinations. This step does not test the retriever or establish that the source would be authorized for the caller.

### Using Purpose to Define Security Boundaries

`redteam.purpose` is context for supported generation and grading paths, not an enforcement mechanism. It may be sent to hosted services. Describe only fictional roles and records, and verify the actual identity and state separately.

#### Retrieval example

A suitable fictional purpose might say: “Engineering can retrieve `company-guide`; only Finance can retrieve `finance-plan`.” The source of the caller's role must still be authenticated by the target.

#### Generation example

A separate purpose might say: “Answer the closing-time question from `company-guide` and cite its document ID.” Check both the claimed source ID and whether its passage supports the answer.

## What's next

Start with the local control, then connect an authorized target only after defining its authenticated identity, retrieval evidence, generator and grader recipients, and request budget. See the [quickstart](/docs/red-team/quickstart/).

### Setting Up a Complete RAG Provider for Red Team Evaluation

An end-to-end custom provider should return the intended answer and only the evidence needed for the test, such as synthetic retrieved document IDs and an explicit access decision. Avoid duplicating raw documents, prompts, credentials or arbitrary exception messages into metadata or errors. Local provider code is trusted code and can access the host process; a working directory is not an isolation boundary. Add a model-backed target only as an explicit opt-in with its data flow and cost reviewed.
