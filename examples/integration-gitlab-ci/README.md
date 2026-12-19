# integration-gitlab-ci (GitLab CI template)

This folder contains a reusable GitLab CI template that runs **promptfoo** in a
pipeline and publishes results as a native GitLab test report.

It is the GitLab counterpart of
[integration-github-action](../integration-github-action): instead of copying a
30-line job into every project, you include one file and extend one hidden job.

## Usage

The folder ships a runnable config, so you can try the example locally first:

```bash
npx promptfoo@latest init --example integration-gitlab-ci
cd integration-gitlab-ci
npx promptfoo@latest eval
```

Then add two entries to your `.gitlab-ci.yml`:

```yaml
include:
  - remote: 'https://raw.githubusercontent.com/promptfoo/promptfoo/main/examples/integration-gitlab-ci/promptfoo-eval.yml'

eval-my-prompts:
  extends: .promptfoo-eval
  variables:
    PROMPTFOO_CONFIG: promptfooconfig.yaml
    PROMPTFOO_PASS_RATE_THRESHOLD: '90'
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
      changes:
        # Track the config and anything it loads; adjust to your layout.
        - promptfooconfig.yaml
        - prompts/**/*
```

Pin `main` to a tag or commit SHA if you want reproducible pipelines:

```yaml
include:
  - remote: 'https://raw.githubusercontent.com/promptfoo/promptfoo/<sha>/examples/integration-gitlab-ci/promptfoo-eval.yml'
```

## What the job does

- Installs the promptfoo CLI on `node:24-alpine` (version controlled by `PROMPTFOO_VERSION`).
- Runs `promptfoo eval` against `PROMPTFOO_CONFIG`.
- Writes `promptfoo-results/results.junit.xml` and `promptfoo-results/results.json`.
- Publishes the JUnit file as a GitLab **test report** and keeps both files as job artifacts. The directory is literal because GitLab does not expand variables in `artifacts:reports:junit`.
- Caches promptfoo's response cache between pipelines (`PROMPTFOO_CACHE_PATH`), which cuts runtime and API cost.
- Fails the job when the pass rate is below `PROMPTFOO_PASS_RATE_THRESHOLD`.

## Variables

| Variable                          | Default                | Meaning                                                                         |
| --------------------------------- | ---------------------- | ------------------------------------------------------------------------------- |
| `PROMPTFOO_VERSION`               | `latest`               | CLI version installed with `npm install -g`. Pin it in CI.                      |
| `PROMPTFOO_CONFIG`                | `promptfooconfig.yaml` | Path to the eval config.                                                        |
| `PROMPTFOO_PASS_RATE_THRESHOLD`   | `100`                  | Pass-rate percentage required for the job to succeed. Read by promptfoo itself. |
| `PROMPTFOO_FAILED_TEST_EXIT_CODE` | `1`                    | Exit code used when the threshold is not met.                                   |
| `PROMPTFOO_SHARE`                 | `false`                | `true` uploads results and prints a promptfoo.app share link.                   |

Provider credentials (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AZURE_*`, …) come
from the project's CI/CD variables as usual — the template does not read them.

Do not put API-scoped GitLab tokens in this job: a promptfoo config can load
custom providers that execute code, so treat every variable available here as
reachable by the config under evaluation.

The same applies to provider keys. A **protected** key is not available in merge
request pipelines, so the job shows up as failed or skipped there; an
**unprotected** key is readable by the config being evaluated, which matters if
untested branches can be pushed by people you would not give the key to. Mark
the keys protected when only trusted refs should receive them, or keep the
`merge_request_event` rule and accept that anyone who can push a branch can read
them - GitLab gives no way to have both.

For self-signed or internal CA certificates, set `PROMPTFOO_INSECURE_SSL=true`
in the extending job.

## Prerequisites

- A GitLab repository with runners available
- LLM provider keys configured as CI/CD variables (masked, and protected if only trusted refs should receive them - see above)
- A [supported Node.js runtime](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support) — the template uses Node 24

## Expected results

The pipeline shows a **Tests** tab with one entry per eval case, artifacts carry
the full JSON export, and the job fails when the configured pass rate is missed.
