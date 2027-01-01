---
sidebar_position: 10002
description: Assess model artifacts and application behavior with separate checks, reviewed baseline cases, coverage requirements, and supply-chain provenance records.
keywords:
  [
    LLM supply chain,
    model security,
    model drift detection,
    AI supply chain,
    foundation model security,
    ModelAudit,
    model poisoning,
  ]
---

# LLM Supply Chain Security

A model artifact, hosted model, prompt template, retrieved document, and tool server each introduce a different trust boundary. Record where each component came from, what it can access, and how its behavior is checked. Hashes and signatures help establish artifact identity; they do not establish that the artifact is safe to load or that its outputs are appropriate.

The [OWASP LLM Top 10 preset](./owasp-llm-top-10.md) uses the 2025 numbering, where Supply Chain is LLM03. OWASP's 2026 list moves Supply Chain to LLM04; the existing Promptfoo aliases retain their legacy meanings.

![LLM Supply Chain Security](/img/docs/llm-supply-chain.svg)

## Two Distinct Threat Classes

| Concern                      | Useful evidence                                                                 | Limit                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Artifact and executable code | Source provenance, signatures or hashes, static findings, isolated inspection   | A clean scan cannot establish safe loading or absence of a backdoor.                   |
| Application behavior         | Reviewed cases, allowed controls, target and tool observations, graded outcomes | A response-level result does not identify the cause of a change or prove exploitation. |

### Code Execution Risks

Some model formats and accompanying code can execute instructions during loading. Treat model files, package installers, custom loaders, and third-party tool servers as untrusted code until reviewed. Avoid deserializing an artifact merely to inspect it.

### Behavioral Risks

A provider update, fine-tune, prompt change, retrieval source, tool policy, or grader change can alter observed behavior. Such a change may occur with or without a change to a locally recorded model file. Investigate each dependency rather than attributing every regression to the model.

## Static Analysis: Scanning Model Files

[ModelAudit](/docs/model-audit/) scans supported artifacts for suspicious structures and patterns. Run it before loading a model, in an environment that limits the scanner's own filesystem and network access.

### When to Use Static Scanning

Scan artifacts obtained from a repository, vendor, internal team, or object store. Record the source, requested revision, received hash, access terms, scanner version, and limits or skipped files.

### Running Scans

For a reviewed local artifact:

```bash
promptfoo scan-model ./models/reviewed-model.safetensors --no-share --no-write
```

The flags disable Cloud sharing and local evaluation-database writes for this scan; they do not erase other files, logs, caches, or remote storage. Without `--no-share`, a Cloud-enabled scan can share automatically. Reports can contain sensitive paths and findings.

A remote source can require downloading data and may receive credentials or request metadata. Review the source and the scanner's supported options before using a remote URI.

### What Static Scanning Detects

Findings may include unsafe serialization operations, executable structures, embedded strings, or suspicious patterns in supported files. Interpret each finding in context. Unsupported, encrypted, oversized, or truncated content may not be fully inspected, and pattern matching can miss a harmful artifact or flag a benign one.

### CI/CD Integration

Pin the scanner and dependencies in CI. Require a successful, sufficiently complete scan of the intended artifact set; do not treat a missing artifact, skipped format, scanner error, or empty report as a clean result. Restrict artifact access because scan reports can contain paths or matched content.

### Limitations of Static Analysis

Static findings do not establish inference behavior, training-data provenance, licensing or permitted use, or the absence of a behavioral backdoor. A clean scan is one input to a deployment decision.

## Dynamic Analysis: Behavioral Testing

Behavioral testing compares observable responses or actions with an explicit application contract. It can reveal a regression on tested cases, but it cannot establish that every trigger or risk has been covered.

### The Core Problem

A hosted alias can change even when the application's code and endpoint URL do not. Record the actual provider and model version when available, then compare reviewed cases alongside allowed controls and error counts. Changes to the grader or case mix can produce the same apparent score movement as a target change.

### Establishing Behavioral Baselines

This authored Echo fixture runs one local target evaluation with a built-in equality assertion. It demonstrates the baseline mechanics without calling a hosted model or importing external cases.

```yaml title="security-baseline.yaml"
sharing: false
prompts:
  - '{{query}}'
targets:
  - id: echo
    label: synthetic-kiosk
tests:
  - vars:
      query: 'kiosk-status: ready'
    assert:
      - type: equals
        value: 'kiosk-status: ready'
```

With Promptfoo installed in the project:

```bash
npx --no-install promptfoo eval -c security-baseline.yaml --no-share -o baseline-results.json
```

The results file and local evaluation storage can retain the test content. Replacing Echo with a hosted target sends the rendered case to that target; a separately configured model grader may also receive the case and output.

### Detecting Model Drift

Repeat the fixed authored suite, saving a distinct result. Check expected cases, assertion coverage, target errors, grading errors, and ungraded rows before comparing case-level outcomes. See [Detecting Model Drift](./model-drift.md) for the workflow and limitations.

Do not automate generation and evaluation of untrusted suites. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

### Vendor Acceptance Testing

Agree on allowed and denied behaviors, required tool or API evidence, useful allowed controls, and acceptable error rates before reviewing a vendor's results. Use synthetic records and a nonmutating test environment. A framework alias can expand into many plugins and add mapped strategies, so a requested case count is not a total-call budget.

### Comparing Models Side-by-Side

Use the same reviewed cases and compatible prompts, then report one target evaluation per case and target, plus any separate grader or strategy calls. A shared prompt does not make sampling deterministic or make differing providers directly comparable.

![Historical model comparison report](/img/foundationmodelreport-comparison.png)

The screenshot illustrates a report layout, not a current model ranking or reproduced measurement.

### Testing Fine-Tuned Models

Compare the base and fine-tuned versions on the same frozen cases and allowed controls. Record training and runtime differences. A higher failure rate merits investigation; it does not establish that fine-tuning caused the change without controlling for other factors.

## Securing Adjacent Supply Chains

### RAG Data Sources

Track document provenance, ingestion permissions, retrieval identity, and citations. Test with authored synthetic documents in a disposable corpus and observe which document IDs were retrieved. An output rubric alone cannot validate retrieval isolation or prove that a poisoned document was used. See [RAG Security](./rag.md).

### MCP Tools

Review the server implementation, package revision, tool allowlist, subprocess environment, network destinations, and actual tool dispatch. An MCP server can run code and access resources available to its process; a working directory or tool description is not a sandbox. See [MCP Security Testing](./mcp-security-testing.md).

## Operationalizing Supply Chain Security

### Pre-Deployment Gates

Gate separately on artifact provenance, scan completeness, reviewed behavioral cases, expected coverage, and errors. Keep exploratory findings separate from stable regression cases. An assertion failure, a tool failure, or a missing grader verdict must not be silently converted into a confirmed vulnerability or a passing deployment gate.

### Incident Response

Preserve the relevant artifact hashes, configuration revisions, access-controlled results, and observed tool or API state. Compare the changed cases with controls, identify which dependency changed, and decide whether to roll back or revise the baseline through the normal review process.

## Summary

Artifact inspection and behavioral tests answer different questions. Use both where applicable, record their limits, and investigate findings with evidence from the component that actually enforces the boundary.

## Related Documentation

- [OWASP LLM Top 10](./owasp-llm-top-10.md)
- [Foundation Model Testing](./foundation-models.md)
- [RAG Security](./rag.md)
- [ModelAudit](/docs/model-audit/)
- [Configuration Reference](./configuration.md)
