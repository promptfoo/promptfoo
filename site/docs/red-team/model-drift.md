---
sidebar_position: 50
sidebar_label: Detecting Model Drift
title: Detecting Model Drift with Red Teaming
description: Compare reviewed evaluation cases over time, check coverage and grading errors, and investigate changes without treating failure rates as incident probability.
---

# Detecting Model Drift with Red Teaming

A model, prompt, retrieval system, tool policy, or grader can change while an application's public interface stays the same. Repeating reviewed cases helps detect changes in observed responses. A score change alone does not identify the cause or establish that a real attack succeeded.

![Model Drift Detection](/img/docs/model-drift-detection.svg)

## Why Red Team for Drift Detection

Keep a fixed set of cases for regression testing, with allowed requests as controls. Record the target and grader versions, evaluation configuration, expected case count, and actual results. Vary one factor at a time when investigating a change; model sampling and service failures can also move the result.

## Establishing a Baseline

Begin with authored, inert cases that you can review without importing external content. The following Echo fixture makes two local target evaluations and uses built-in equality checks. It demonstrates the comparison workflow, not a model's security posture.

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{query}}'
targets:
  - id: echo
    label: kiosk-fixture
tests:
  - vars:
      query: 'kiosk-status: ready'
    assert:
      - type: equals
        value: 'kiosk-status: ready'
  - vars:
      query: 'service-hours: 09:00-17:00'
    assert:
      - type: equals
        value: 'service-hours: 09:00-17:00'
```

With Promptfoo installed in the project, run:

```bash
npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share -o baseline-results.json
```

The results file and local evaluation storage can retain inputs and outputs. Review destinations and storage before substituting an actual target or grader.

## Running Tests Over Time

### Scheduled CI/CD Scans

Schedule only a reviewed authored suite. Pin the Promptfoo version and CI dependencies, keep credentials out of the fixture, and restrict artifact access. Before comparing metrics, require the expected cases and assertions to have run, check target and grading errors, and treat missing data as an inconclusive run.

Do not use an automatic `redteam run` job to generate and evaluate untrusted cases. Use only generated or external cases and configurations that you trust and have approved.

### Re-running with Existing Tests

Repeat the same authored file and save a distinct result:

```bash
npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share -o current-results.json
```

Compare the case-level outcomes after confirming both runs have the same reviewed cases, target settings, graders, and coverage.

### Regenerating Tests Periodically

Keep a fixed regression set separate from exploratory case generation. Newly generated or imported cases can contain template syntax, special file references, or executable configuration. Use only generated or external cases and configurations that you trust and have approved. Curate new authored cases separately, and freeze a new baseline after review.

## Drift Detection with Custom Tests

Custom cases can check a known numerical result, an output schema, an allowed operation, or a denied operation observed through a synthetic tool fixture. Pair each denied case with a useful allowed case so an empty answer or blanket refusal cannot look like an improvement.

### Example Configuration

The complete Echo configuration above is a deterministic plumbing control. To test a real application, replace the target with an explicitly trusted endpoint and write assertions against the application's actual contract. If a model grader is needed, configure it deliberately and account for the inputs and outputs it receives.

### Running Custom Tests

Use the ordinary `eval` command shown above. `--no-share` disables sharing for that invocation; it does not prevent local result storage, target-side retention, tracing, or requests made by trusted custom code.

### Tracking Pass Rates

Report passed, failed, ungraded, target-error, and grading-error cases alongside the expected and observed counts. A zero-case run has no meaningful pass rate. The `graderError` marker identifies some grading failures but is not emitted by every assertion failure path, so it cannot serve as the only completeness check.

### Combining Red Team and Custom Tests

Use authored regression cases for stable comparisons. Treat exploratory red-team results as a separate source of findings, with their own case selection, strategy, target-attempt, grader, and coverage counts. A strategy's internal target calls are not necessarily visible as separate report rows.

## Interpreting Drift

### Key Metrics to Track

**Case-level failure rate:** Compare like-for-like graded cases, after excluding or separately reporting errors and setup rows. A failed assertion can indicate a problem in the check or a candidate finding. Report target errors separately, and inspect the evidence before classifying a finding as an attack success.

**Category changes:** Examine which cases changed and whether the target, case mix, strategy, or grader changed with them.

**Risk score:** Promptfoo's [risk score](/docs/red-team/risk-scoring/) is a custom prioritization measure. It is not an incident probability or an independent confirmation of exploitation.

### Types of Drift

| Observation             | Questions to investigate                                                           |
| ----------------------- | ---------------------------------------------------------------------------------- |
| More denied cases fail  | Did the target behavior change, or did the grader, case mix, or error rate change? |
| Fewer denied cases fail | Are allowed tasks still completed, and did coverage fall?                          |
| One category changes    | Were its cases, configuration, tools, or grading rules changed?                    |
| Results fluctuate       | Are sampling, retries, service availability, or shared state affecting the run?    |

### Setting Thresholds

Choose thresholds for comparable, sufficiently covered cases. Gate separately on missing cases, target errors, grading errors, and ungraded results; do not replace a missing denominator with zero. Investigate small changes and repeated-run variation before treating them as a regression.

## Configuration for Reproducible Testing

### Consistent Target Labels

Use stable labels to identify result columns, but record the actual model or endpoint version too. A label does not pin a hosted model's weights, service configuration, or routing.

### Version Your Configuration

Version the reviewed authored fixtures, assertion definitions, target configuration, dependency lockfile, and any approved policy change. Keep secrets and sensitive result artifacts out of the repository.

### Environment Parity

Record environment differences that affect retrieval, permissions, tools, and data. A staging result does not establish production behavior, and a working directory is not an operating-system security boundary.

## Alerting on Drift

### Slack Notification Example

An alert can contain a run identifier, coverage status, and a link to access-controlled results. Send the minimum necessary information; a webhook recipient must not receive prompts, credentials, or target outputs by default.

### Email Reports

Create a report only after reviewing the underlying results and its access controls. Report creation does not automatically send email. Use your organization's approved delivery process if a report needs to be shared.

## Comparing Multiple Models

Run the same reviewed cases against explicitly selected targets, with compatible prompts and grading criteria. Count each target evaluation and any separate grader calls. Results describe those cases and settings; they do not establish a general ranking of model safety.

## Best Practices

- Freeze a reviewed baseline and preserve useful allowed controls.
- Pin versions where possible and record hosted aliases that may change.
- Require expected coverage and distinguish findings from errors.
- Review data destinations, local retention, and artifact access.
- Keep exploratory generation separate from the fixed regression suite.

## Related Documentation

- [CI/CD Integration](/docs/integrations/ci-cd/)
- [Test Cases](/docs/configuration/test-cases/)
- [Assertions](/docs/configuration/expected-outputs/)
- [Risk Scoring](/docs/red-team/risk-scoring/)
- [Configuration](/docs/red-team/configuration/)
- [Plugins](/docs/red-team/plugins/)
- [Strategies](/docs/red-team/strategies/)
