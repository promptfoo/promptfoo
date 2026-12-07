# integration-inspect-osworld (OSWorld via Inspect)

This wrapper imports the [Inspect OSWorld integration](https://github.com/UKGovernmentBEIS/inspect_evals/tree/main/src/inspect_evals/osworld), then starts Inspect for each selected sample. Inspect manages the desktop environment, model calls, screenshots, computer actions, and task-specific scorer; Promptfoo parses the result and applies a Python assertion. See the [OSWorld paper](https://arxiv.org/abs/2404.07972).

## Current run hold

Do not evaluate either bundled config until external dataset rows can be loaded literally and the environment boundary has been reviewed. `osworld_tests.py` imports the entire selected dataset and places each external instruction in `vars.prompt`; a later metadata filter does not limit that import or establish safe handling of those values. The reference dependency version exposed 21 small-suite samples and 246 full-suite samples with connected tasks. These are version-specific counts, not limits on tool, model, HTTP, or retry activity.

Copy the files for inspection only:

```bash
npx promptfoo@latest init --example integration-inspect-osworld
cd integration-inspect-osworld
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

The local Python provider, test generator, assertion, dependencies, Docker setup, and Inspect subprocess are trusted executable code. A container label alone does not prove host, credential, network, or resource isolation. A reviewed run needs a pinned image and dependencies, a fresh synthetic environment, explicit mounts and egress policy, a single authored task, a target and scoring budget, and a cleanup plan. The selected model receives task instructions and potentially screenshots or tool context; Inspect logs can retain screenshots, trajectories, tool calls, outputs, and scorer artifacts. Promptfoo results and OTLP traces add separate local stores. Cloud sharing must be disabled separately if not intended.

The following reference section is preserved as a historical report. Its measurements are not a current run recipe, proof of reproducibility, or permission to load the external suite.

## Reference GPT-5.5 run

A local traced run of the generated 21-sample suite with exact `sample_id`
selectors and `--max-concurrency 6` completed in 20m 9s. GPT-5.5 passed 13
samples and produced 7 scored failures. One concurrent run hit an Inspect
computer-tool runtime error before scoring; rerunning that exact `sample_id`
alone with `--max-concurrency 1` completed normally with score `0.0`. After
that rerun, the report had 13 passes, 8 scored failures, 0 provider errors, and
mean OSWorld score `0.665`. Promptfoo recorded 21 trace records and 21
Python provider spans for the concurrent run.

For larger benchmark reports, rerun provider-error samples by exact `sample_id`
before publishing a pass rate. Count reruns that produce an OSWorld score as
normal passes or failures, and keep repeated provider errors separate from
scored benchmark failures.

For the full supported corpus, a local GPT-5.5 run on April 30, 2026 used
`promptfooconfig.full.yaml`, `--max-concurrency 3`, and a 6-vCPU / 16-GiB
Colima VM. The 246-sample run took 5h27m5s and used 54,421,072 total tokens.
The raw run ended at 138 passes, 101 scored failures, and 7 provider errors.
Rerunning those seven rows one at a time recovered one pass and two ordinary
scored failures; four rows repeated as provider errors. The reconciled report
was therefore 139 passes, 103 scored failures, 4 provider errors, and mean
OSWorld score `0.594` across the 242 scored rows. The seven targeted reruns
added 1,917,890 tokens.

The repeated provider errors were not model failures: one row reproduced an
Inspect computer-tool runtime error, one row reproduced an OSWorld scorer
missing-image-artifact error, and two VLC rows reproduced an OSWorld scorer
environment error. Keep those rows outside the scored denominator unless a
later rerun produces an OSWorld score.
