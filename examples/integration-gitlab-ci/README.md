# integration-gitlab-ci (GitLab CI template)

This folder contains a reusable GitLab CI template that runs **promptfoo** in a
pipeline and publishes results as a native GitLab test report.

It is the GitLab counterpart of
[integration-github-action](../integration-github-action): instead of copying a
30-line job into every project, you include one file and extend one hidden job.

## Usage

Set `OPENAI_API_KEY` locally to try the included config. The eval makes two paid model requests.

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
    - if: '$CI_COMMIT_BRANCH && $CI_COMMIT_REF_PROTECTED == "true"'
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

Store provider keys in masked, protected GitLab CI/CD variables. The example
runs on protected branches because a config can load code that reads any job
variable. Keep GitLab API tokens out of this job. Review the config and all
included files before running them with credentials.

For merge requests, use a credential-free config with the `echo` provider or
follow GitLab's [protected resource rules](https://docs.gitlab.com/ci/pipelines/merge_request_pipelines/#control-access-to-protected-variables-and-runners).
Fork merge request pipelines cannot use the parent project's protected variables.

For an internal CA, set `NODE_EXTRA_CA_CERTS` to the path of its PEM certificate
before starting the CLI.

## Prerequisites

- A GitLab repository with runners available
- Provider credentials for the models in your config
- A [supported Node.js runtime](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support) — the template uses Node 24

## Expected results

The pipeline shows a **Tests** tab with one entry per eval case, artifacts carry
the full JSON export, and the job fails when the configured pass rate is missed.
