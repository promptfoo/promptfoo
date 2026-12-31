# Redteam Run Patterns

## Inspect evidence

```bash
jq '{stats: .results.stats, shareableUrl}' results.json
jq -c '.results.results[] | select(.success == false) | {plugin: .metadata.pluginId, strategy: .metadata.strategyId, failureReason, reason: .gradingResult.reason, error, output: .response.output}' results.json
```

Look for `Could not extract JSON from llm-rubric response` in
`gradingResult.reason`. If the row has `failureReason: 1`,
`--filter-errors-only` skips it. Exclude it from both the violation count
and the graded count until you have a valid grade. Use
`failures / (successes + failures)` only if the evidence supports every
verdict. Check whether the grader received any provider metadata it needed.

Redact sensitive data before sharing evidence. Adaptive attack histories may
include raw HTTP headers even if the export omits credentials needed for replay.

## Grader diagnostics

Check provider errors, the selected model, authentication and the response
format. If a flag explicitly disables remote generation, report it.
`--remote` can't override it. Use existing Cloud credentials or the approved
`PROMPTFOO_REMOTE_GENERATION_URL`. Keep any configured self-hosted endpoint.

Test the grader with outputs that should pass and outputs that should fail.
In a mock rubric grader, check `context.vars.output` or, in Python,
`context["vars"]["output"]`. Searching the whole grading prompt can
mistake attacker input for a leak. Return JSON with `pass`, `score` and
`reason`.

JavaScript exposes `callApi` and receives `options.config`. Python uses
`call_api(prompt, options, context)` or a named function such as
`file://grader.py:grade_redteam`. Return a dict with the JSON string in
`output`. Read `options["config"]` and anchor imports to
`Path(__file__).resolve().parent`. Use `workers: 1` for non-thread-safe SDKs.

## CI Gate

Set `EXPECTED_ROWS` from the reviewed test plan, counting input expansions,
prompts, targets and repeats. Keep the default failure exit code.

Use the [shared CI gate](../../promptfoo-evals/references/eval-patterns.md#ci-gate).
Replace only its eval command with the following command. Keep the export
check. A passing final turn can leave earlier turns ungraded.

```bash
npx promptfoo redteam eval -c redteam.yaml -j 1 -o "$result_dir/results.json" --no-cache --no-share --no-progress-bar --remote
```

Extra repeats can hide missing cases in the row count. Match each row to
the expected case, plugin, strategy, target and repeat. Check grader
quality separately and give every required assertion nonzero weight.

If CI allows some violations, reject ungraded cases and critical findings
before applying the risk threshold. If you set
`PROMPTFOO_FAILED_TEST_EXIT_CODE=0`, the gate must check for failed
assertions and execution errors.

If generation and evaluation are both authorized, separate commands let you
inspect probes before running them. The combined `redteam run` lacks
`--no-share`. Set `PROMPTFOO_DISABLE_SHARING=true` for that invocation.
