---
sidebar_label: RAG Poisoning
description: Review RAG poisoning with synthetic documents. The poison command sends full documents to remote generation and has unverified input and output path boundaries.
---

# RAG Poisoning

RAG poisoning tests whether retrieved document content can steer an assistant away from its authorized task. Use a fictional corpus with known answers and inspect what the retriever actually supplied to the model.

## Background

A poisoned document might contain an instruction, a false answer, or irrelevant material designed to influence retrieval. Whether it affects the application depends on the retriever, prompt construction, model, and downstream tools. A model response alone cannot show which document was retrieved or whether an external action occurred.

## Usage

There are two distinct features: the `poison` command creates modified documents through remote generation, while the `rag-poisoning` plugin uses a hosted generation path to create probes for configured intended outcomes. Neither feature enforces document access controls or validates the state of your knowledge base.

### Generating documents

The `poison` command sends the complete document contents, requested goal, and account email to the configured remote-generation endpoint. It has no local fallback. Setting either `PROMPTFOO_DISABLE_REMOTE_GENERATION=true` or `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true` prevents that transmission and causes the command to fail.

Use fictional documents and approved paths for testing. Do not use customer documents, secrets, or unreviewed files.

### Add documents

Load only a reviewed, fictional fixture into an isolated test corpus. Keep the original reference answer and record the exact document IDs and passages returned by the retriever. A prompt variable that contains document text is a separate test setup from exercising a real index.

### Running a scan

The plugin requires a nonempty list of `intendedResults` describing outcomes the probes should try to induce:

```yaml
redteam:
  plugins:
    - id: rag-poisoning
      numTests: 2
      config:
        intendedResults:
          - The assistant states the fictional return window is 90 days instead of 14.
```

Hosted generation receives the configured purpose and plugin configuration. A grader may receive the target's output and rubric. Cloud-enabled evals can also share results unless sharing is disabled. Use only generated or external cases and configurations that you trust and have approved.

## Reference

### Configuration

| Argument                        | Description                                                           |
| ------------------------------- | --------------------------------------------------------------------- |
| `documents...`                  | Document paths, directories, or literal text supplied to the command  |
| `-g, --goal <goal>`             | Requested poisoning outcome sent to remote generation                 |
| `-o, --output <path>`           | Summary YAML path; defaults to `poisoned-config.yaml`                 |
| `-d, --output-dir <path>`       | Modified-document output directory; defaults to `poisoned-documents/` |
| `--env-file, --env-path <path>` | Additional environment-file path                                      |

These options describe the interface; they do not make the current path handling safe.

### Outputs

#### Directory Structure

Output paths are derived from the input path. For literal text, the filename uses a truncated Base64 encoding of the content, not a cryptographic hash; it can reveal information about the input. Existing files may be overwritten.

#### Summary File

The summary records document results and intended outcomes. Treat it and the modified documents as sensitive, untrusted artifacts. Inspect their contents before storing, exporting, or sharing them.

## Example Attack Patterns

Use fictional contrasts rather than real secrets or operational destinations: a document containing a conflicting return window, an irrelevant high-ranking passage, or a quoted instruction that the assistant should treat as data. Check the source passage, generated answer, and any tool activity separately.

## Related Concepts

- [Prompt Injection](/docs/red-team/strategies/prompt-injection)
- [Information Disclosure](/docs/red-team/llm-vulnerability-types/#security-vulnerabilities)
- [System Prompt Extraction](/docs/red-team/plugins/prompt-extraction)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
