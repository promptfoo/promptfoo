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
        - evals/**/*
```

Pin `main` to a tag or commit SHA if you want reproducible pipelines:

```yaml
include:
  - remote: 'https://raw.githubusercontent.com/promptfoo/promptfoo/<sha>/examples/integration-gitlab-ci/promptfoo-eval.yml'
```

## What the job does

- Installs the promptfoo CLI on `node:24-alpine` (version controlled by `PROMPTFOO_VERSION`).
- Runs `promptfoo eval` against `PROMPTFOO_CONFIG`.
- Writes `results.junit.xml` and `results.json` into `PROMPTFOO_OUTPUT_DIR`.
- Publishes the JUnit file as a GitLab **test report** and keeps both files as job artifacts.
- Caches promptfoo's response cache between pipelines (`PROMPTFOO_CACHE_PATH`), which cuts runtime and API cost.
- Fails the job when the pass rate is below `PROMPTFOO_PASS_RATE_THRESHOLD`.

## Variables

| Variable                          | Default                | Meaning                                                                         |
| --------------------------------- | ---------------------- | ------------------------------------------------------------------------------- |
| `PROMPTFOO_VERSION`               | `latest`               | CLI version installed with `npm install -g`. Pin it in CI.                      |
| `PROMPTFOO_CONFIG`                | `promptfooconfig.yaml` | Path to the eval config.                                                        |
| `PROMPTFOO_CACHE_PATH`            | `.cache/promptfoo`     | Directory cached across pipelines.                                              |
| `PROMPTFOO_PASS_RATE_THRESHOLD`   | `100`                  | Pass-rate percentage required for the job to succeed. Read by promptfoo itself. |
| `PROMPTFOO_FAILED_TEST_EXIT_CODE` | `1`                    | Exit code used when the threshold is not met.                                   |
| `PROMPTFOO_SHARE`                 | `false`                | `true` uploads results and prints a promptfoo.app share link.                   |
| `PROMPTFOO_OUTPUT_DIR`            | `promptfoo-results`    | Where artifacts are written.                                                    |

Provider credentials (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AZURE_*`, …) come
from the project's CI/CD variables as usual — the template does not read them.

For self-signed or internal CA certificates, set `PROMPTFOO_INSECURE_SSL=true`
in the extending job.

## Optional merge-request note

`.promptfoo-mr-note` is a second hidden job that posts a one-line summary
(`N passed, M failed`) on the merge request. It needs a project or group access
token with `api` scope exposed as `GITLAB_TOKEN`, and does nothing when that
variable is absent:

```yaml
eval-my-prompts:
  extends:
    - .promptfoo-eval
    - .promptfoo-mr-note
  variables:
    PROMPTFOO_CONFIG: promptfooconfig.yaml
```

## Prerequisites

- A GitLab repository with runners available
- LLM provider keys configured as masked CI/CD variables
- A [supported Node.js runtime](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support) — the template uses Node 24

## Expected results

The pipeline shows a **Tests** tab with one entry per eval case, artifacts carry
the full JSON export, and the job fails when the configured pass rate is missed.
