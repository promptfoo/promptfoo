---
sidebar_label: Splunk
sidebar_position: 78
title: Integrate Promptfoo with Splunk
description: Project reviewed Promptfoo assertion failures into Splunk HEC events. Reject incomplete or errored scans and keep prompts and outputs out of the event feed.
---

# Integrate Promptfoo with Splunk

Splunk's [HTTP Event Collector](https://docs.splunk.com/Documentation/Splunk/latest/Data/UsetheHTTPEventCollector) (HEC) can ingest events derived from Promptfoo results. Export a specific trusted evaluation, review the fields you intend to send, and use a reviewed uploader. Promptfoo does not include a built-in Splunk transformer.

## Overview

Keep the eval gate and the SIEM upload separate. An assertion failure can be useful for triage, but it is not proof of an exploit; provider errors must not be reported as security findings. Full eval exports can contain prompts, model responses, configuration, and secrets, so do not forward the original report to HEC.

## Prerequisites

- An authorized target and a separately reviewed, trusted test suite. Loading an untrusted generated suite can execute code or resolve file references.
- A pinned Promptfoo installation and `jq`.
- A verified HTTPS HEC endpoint, a narrowly scoped HEC token, and an index with appropriate access and retention rules.
- An uploader you have reviewed and pinned in your own repository.

## Export red team results

Run the reviewed suite and write its report directly, avoiding a race with another run's `latest` evaluation:

```bash
npx --no-install promptfoo eval --no-share -c reviewed-redteam.yaml -o redteam-results.json
```

The eval may exit with the failed-test code (100 by default) when assertions fail. Preserve that status for the gate, and treat any provider or execution error separately. `--no-share` disables automatic sharing for this eval; it does not disable provider, generation, grading, telemetry, or local database/cache activity.

To export an existing run, use its explicit eval ID rather than `latest`:

```bash
promptfoo export eval '<eval-id>' -o redteam-results.json
```

## Send findings to Splunk HEC

Create a small allowlisted projection rather than copying arbitrary result objects. This example accepts only reviewed `llm-rubric` or `promptfoo:redteam:*` grades, rejects other assertion types, and selects assertion failures (`failureReason: 1`) with a bounded plugin ID. It emits one HEC event per accepted failure. It excludes prompts, responses, provider IDs, URLs, and grading reasons.

```jq title="scripts/promptfoo-splunk.jq"
def count_value: type == "number" and . >= 0 and floor == .;
def graded:
  ((.gradingResult.assertion.type? | type) == "string")
  or any(.gradingResult.componentResults[]?; (.assertion.type? | type) == "string");
def grader_error:
  any(.gradingResult | .. | objects; .metadata.graderError? == true);
def supported_grades:
  all(.gradingResult | recurse(.componentResults[]?) | .assertion.type? | select(. != null);
    type == "string" and (. == "llm-rubric" or startswith("promptfoo:redteam:")));
def safe_plugin:
  (.testCase.metadata.pluginId | type) == "string"
  and (.testCase.metadata.pluginId | test("^[A-Za-z0-9_.:-]{1,80}$"));
.results as $r
| if ($expected | count_value) and $expected > 0
     and ($r.results | type) == "array"
     and ($r.stats.successes | count_value)
     and ($r.stats.failures | count_value)
     and ($r.stats.errors | count_value)
     and $r.stats.errors == 0
     and ($r.results | length) == $expected
     and ($r.stats.successes + $r.stats.failures + $r.stats.errors) == $expected
     and all($r.results[]; graded and supported_grades and (grader_error | not)
       and ((.success == true and .failureReason == 0)
         or (.success == false and .failureReason == 1 and safe_plugin)))
     and ([$r.results[] | select(.success == true)] | length) == $r.stats.successes
     and ([$r.results[] | select(.success == false)] | length) == $r.stats.failures
  then $r.results[]
       | select(.success == false and .failureReason == 1)
       | .testCase.metadata as $m
       | { source: "promptfoo", sourcetype: "promptfoo:redteam",
           event: { event_type: "assertion_failure", plugin_id: $m.pluginId } }
  else error("Incomplete, ungraded, or errored eval report")
  end
```

```bash
jq -c --argjson expected 20 -f scripts/promptfoo-splunk.jq redteam-results.json > splunk-events.jsonl
```

Replace `20` with the independently determined expected row count for your suite. The projection stops on missing coverage, missing or unsupported assertions, invalid plugin IDs, provider errors, inconsistent counts, and marked nested grader errors; a failed-test exit code by itself is insufficient. This allowlist is not a general error classifier: other matcher types, such as similarity checks, can fail without a grader-error marker. Verify the specific graders and independent service-health controls before deploying it. Review the projected fields before uploading. An empty event file means the filter emitted no event; it does not establish that the scan passed or completed. Send only the projected events through your reviewed HEC client. Verify the collector hostname, require certificate verification, avoid redirects to another origin, and keep the HEC token out of command arguments and logs. Do not download and execute a mutable third-party transformer in a job that has tokens or private reports.

## GitHub Actions example

A restricted, manually triggered workflow can run the eval, project the report, and invoke your repository's reviewed uploader. The example assumes the lockfile includes Promptfoo, `reviewed-redteam.yaml` is trusted, and `scripts/upload-hec` already validates its destination, credentials, and responses.

```yaml title=".github/workflows/redteam-splunk.yml"
name: Promptfoo red team results to Splunk
on:
  workflow_dispatch:
jobs:
  redteam:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '24'
      - run: npm ci
      - name: Evaluate trusted suite
        id: eval
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
        run: |
          status=0
          npx --no-install promptfoo eval --no-share -c reviewed-redteam.yaml -o redteam-results.json || status=$?
          if [ "$status" -ne 0 ] && [ "$status" -ne 100 ]; then exit "$status"; fi
          echo "status=$status" >> "$GITHUB_OUTPUT"
      - name: Project events
        env:
          EXPECTED_RESULTS: '20' # Set from the reviewed suite
        run: jq -c --argjson expected "$EXPECTED_RESULTS" -f scripts/promptfoo-splunk.jq redteam-results.json > splunk-events.jsonl
      - name: Upload reviewed event projection
        env:
          SPLUNK_HEC_URL: ${{ secrets.SPLUNK_HEC_URL }}
          SPLUNK_HEC_TOKEN: ${{ secrets.SPLUNK_HEC_TOKEN }}
        run: scripts/upload-hec splunk-events.jsonl
      - name: Enforce eval result
        if: steps.eval.outputs.status != '0'
        run: exit 1
```

Change the accepted failed-test code if your project overrides `PROMPTFOO_FAILED_TEST_EXIT_CODE`. Keep the uploader and HEC credentials unavailable to untrusted branches or pull requests.

## Search in Splunk

For the event schema above:

```text
index=security sourcetype="promptfoo:redteam" event_type="assertion_failure"
| stats count as failed_assertions by plugin_id
| sort - failed_assertions
```

Counts describe exported assertion failures, not unique vulnerabilities or attack likelihood.

## Enterprise webhooks

[Enterprise webhooks](/docs/enterprise/webhooks) can emit `issue.created` and `issue.updated` events. A separately operated receiver can verify the webhook, project approved fields, and send those events to HEC. Webhook payloads may contain sensitive issue details; do not forward the whole payload by default.

## Security notes

- Limit access to the original export, projected events, HEC token, and destination index.
- Strip flags can remove selected fields from an export, but they do not sanitize every field or prevent other recipients from receiving data.
- Check scan completeness, provider errors, conversion failures, and HEC responses independently of the finding count.
