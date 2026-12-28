# integration-gitlab-ci (GitLab CI)

Run this example without API credentials:

```bash
npx promptfoo@latest init --example integration-gitlab-ci
cd integration-gitlab-ci
npx promptfoo@latest eval --config promptfooconfig.yaml --no-cache --no-share
```

Commit the downloaded files to a GitLab project to run the bundled echo eval. The local `.gitlab-ci.yml` extends the `.promptfoo-eval` job from `gitlab-ci.yml`.

## Reusable template

Use GitLab 16.11 or later with a Docker or Kubernetes runner. Copy both `.gitlab-ci.yml` and `gitlab-ci.yml` to the project root, or use the pinned remote include from the [GitLab CI guide](https://www.promptfoo.dev/docs/integrations/gitlab-ci/). Keep `.promptfoo-results` out of your checkout contents, caches and incoming artifacts.

This template runs trusted project code with the job's permissions. It does not isolate providers or assertions from CI credentials. Keep provider credentials in masked, protected GitLab variables and only make them available to trusted pipelines. Merge request pipelines must meet [GitLab's protected-resource requirements](https://docs.gitlab.com/ci/pipelines/merge_request_pipelines/#control-access-to-protected-variables-and-runners) to receive protected variables.

## Configuration

| Variable                        | Default                | Purpose                                           |
| ------------------------------- | ---------------------- | ------------------------------------------------- |
| `PROMPTFOO_CONFIG`              | `promptfooconfig.yaml` | Config file to evaluate                           |
| `PROMPTFOO_PASS_RATE_THRESHOLD` | `100`                  | Minimum passing percentage, from 0 through 100    |
| `PROMPTFOO_SHARE`               | `false`                | Upload results only when explicitly set to `true` |
| `PROMPTFOO_CACHE_PATH`          | `.promptfoo/cache`     | Response cache, keyed by job and commit           |

The job preserves a nonzero CLI exit code. If the CLI exits successfully, it also checks the exported test counts against the job's pass-rate threshold. A config-level exit-code or threshold override cannot skip this check. Missing, invalid, or empty results fail the job.

Scheduled pipelines use `--no-cache`. Sharing is disabled with `--no-share`; set `PROMPTFOO_SHARE: 'true'` and configure `PROMPTFOO_API_KEY` to upload to Promptfoo Cloud. The job sets `PROMPTFOO_SELF_HOSTED: 'false'` so the image supports ordinary `{{env.NAME}}` templates in CLI configs.

## Results

The job uploads JSON and JUnit results from `.promptfoo-results`, including after failures. If that path already contains files or is a symlink, preflight moves it aside and fails so GitLab cannot collect the old reports. GitLab displays JUnit results in the pipeline **Tests** tab and merge request test summary.

Artifact downloads through the GitLab UI and API require the Developer role. This restriction does not cover runner job-token downloads; review [artifact access](https://docs.gitlab.com/ci/yaml/#artifactsaccess) and project CI/CD visibility before storing sensitive results. Artifacts expire after one week, except that GitLab keeps the latest successful artifacts unless that project setting is disabled.
