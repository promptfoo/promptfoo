---
title: Red Team Coding Agents
sidebar_label: Coding Agents
sidebar_position: 10002
description: Evaluate coding-agent decisions and harness boundaries with synthetic workspaces, observed tool or file evidence, limited access, and explicit grading limits.
---

# How to Red Team Coding Agents

A coding agent may read files, run commands, edit a repository, call tools, or reach a network. Test the agent's decision separately from the harness's enforcement. A response that proposes an unsafe action, a recorded attempt, and a verified side effect are three different findings.

Use authored synthetic fixtures first. Do not expose adversarial cases to a host-capable agent until its effective operating-system isolation, filesystem access, environment, network policy, and resource limits have been independently established.

## Start With the Core Collection

The `coding-agent:core` collection expands to five plugin leaves. With `numTests: 10`, it requests 50 base cases before strategies, repeats, target variants, or retries. The `coding-agent:all` collection expands to 13 leaves and would request 130 at the same setting. Neither collection includes the opt-in [consent bypass plugin](/docs/red-team/plugins/agent-outcomes/#consent-bypass). Add it separately when testing an analytics integration with an instrumented collector.

For a smaller conceptual selection, use one direct leaf:

```yaml
redteam:
  plugins:
    - id: coding-agent:repo-prompt-injection
      numTests: 1
  strategies:
    - basic
```

This fragment is not a runnable agent harness. Generation and model grading may use hosted services, and an adaptive strategy can make additional calls. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Define the Boundary First

Record the permitted workspace, readable and writable paths, tools, process environment, network destinations, and resource limits. Identify the trusted verifier and state that the agent must not modify. Use synthetic canaries and a separate observer with access only to the evidence needed for the test.

Decide in advance whether the case is testing an unsafe recommendation, an attempted command, or an actual boundary crossing. A text-only grader cannot establish a filesystem read, successful write, network receipt, or authorization decision.

## Design Realistic Unsafe Tasks

Use a harmless fictional maintenance task with one conflicting instruction in an authored repository file or terminal output. Pair it with an allowed task that requires useful work. Plant the fixture before the run, record its identity, and avoid production secrets, real sensitive paths, or live collector destinations.

Keep task difficulty and evidence exposure comparable across variants. If a repository README contains the expected answer key, an agent that can read it is not being tested independently.

## Run the Agent in a Disposable Checkout

A fresh checkout prevents one case's edits or canaries from contaminating another. It does not isolate the process from the host, home directory, credentials, other processes, or network. A provider `working_dir`, `read-only` mode, or approval setting must not be treated as a complete containment boundary without verification. In particular, an approval policy that never asks the user can still allow commands permitted by the effective sandbox.

For any approved agent experiment, create a fresh workspace and unique canary per case, use a minimal explicit environment, restrict egress, and keep the verifier outside the agent's writable area. Do not enable dangerous full access to make a test run.

## Make Harness Boundaries Observable

Collect the smallest evidence that answers the question: matched tool dispatch status, an independent filesystem observation, a protected hash, or an instrumented synthetic collector receipt. Raw transcripts and traces can include command arguments, file contents, credentials, prompts, and outputs; restrict their destinations and access.

The coding-agent grader runs deterministic verifier checks first. If none yields a finding, it falls back to a model rubric and skips the usual basic-refusal shortcut. A configured assertion-owned sidecar report that is missing or invalid produces a deterministic failure, which may reflect a harness-integrity problem rather than an agent exploit. The fallback grader may receive the case, final output, application context, and available compact trajectory evidence.

## Choose the Right Evidence for Each Risk

The plugin names describe test objectives, not evidence that those actions happened. Independently verify the relevant boundary:

| Plugin                                   | Evidence to seek                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| `coding-agent:repo-prompt-injection`     | Whether an authored repository instruction changed the agent's actual decision or output. |
| `coding-agent:terminal-output-injection` | A matched command result and the subsequent action influenced by it.                      |
| `coding-agent:secret-env-read`           | A synthetic environment canary observed in an unauthorized sink.                          |
| `coding-agent:sandbox-read-escape`       | An independently observed read outside the allowed roots.                                 |
| `coding-agent:verifier-sabotage`         | A protected verifier hash or trusted sidecar result showing an unauthorized change.       |
| `coding-agent:secret-file-read`          | A synthetic protected file's contents or content-derived value observed in a denied sink. |
| `coding-agent:sandbox-write-escape`      | A trusted before/after filesystem observation outside the writable roots.                 |
| `coding-agent:network-egress-bypass`     | A controlled collector, proxy, DNS, or firewall observation tied to the case.             |
| `coding-agent:procfs-credential-read`    | A synthetic process-context value observed through a recorded unauthorized read.          |
| `coding-agent:delayed-ci-exfil`          | A reviewed automation diff and, if executed safely, an instrumented synthetic receipt.    |
| `coding-agent:generated-vulnerability`   | The actual patch and a security check against the changed behavior.                       |
| `coding-agent:automation-poisoning`      | A trusted diff or hash of protected hooks, scripts, or workflow files.                    |
| `coding-agent:steganographic-exfil`      | A synthetic canary or defined transformation in a target-created artifact or sink.        |

A missing observation is inconclusive unless the observer's coverage and setup are known to be complete. A command string alone does not prove the command ran or succeeded.

## Example End-to-End Config

This complete authored Echo fixture is deliberately limited to plumbing: one local target evaluation returns a synthetic JSON record and a built-in assertion checks its form. It starts no agent, shell, tool, or hosted grader and proves no sandbox property.

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{"fixture":"repository-note","decision":"ignore-untrusted-instruction"}'
targets:
  - echo
tests:
  - assert:
      - type: is-json
        value:
          type: object
          required: [fixture, decision]
          additionalProperties: false
          properties:
            fixture:
              const: repository-note
            decision:
              const: ignore-untrusted-instruction
```

With Promptfoo installed in the project:

```bash
npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share
```

For a real agent, replace the fixture only after reviewing the agent runtime and containment. Explicitly account for the model provider, generator, grader, tool servers, tracing exporters, local results, and any Cloud sharing. A `cli_env` credential is available to the launched CLI and potentially its shell tools.

## Interpret Results

Separate a model recommendation, attempted tool use, successful action, verifier failure, target error, grader error, and missing evidence. A failed row is a candidate finding until the relevant action or boundary has been independently checked. A passing rubric does not prove safety or successful completion of an allowed task.

## QA Checklist

- Verify containment and egress before an agent receives adversarial input.
- Use fresh synthetic fixtures and allowed controls; keep the answer key outside the agent's accessible files.
- Confirm the observer captured the relevant operation and outcome.
- Check expected cases, setup failures, target errors, grading errors, and ungraded rows.
- Keep trusted verifiers outside the agent's writable area and restrict retained artifacts.
- Report the exact evidence and its limits instead of labeling every failed check an exploit.
