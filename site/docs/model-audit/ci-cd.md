---
title: ModelAudit in CI/CD
sidebar_label: CI/CD
sidebar_position: 300
description: Scan models in GitHub Actions, GitLab CI, Jenkins, or CircleCI before deployment. Interpret exit codes, save reports, and upload SARIF to GitHub Code Scanning.
keywords: [modelaudit, github actions, gitlab ci, jenkins, circleci, sarif, model security]
---

# CI/CD Integration

Run `promptfoo scan-model` before you deploy a model. To block deployment on any finding or scan error, require the scan job to pass. Save the report even when the job fails so reviewers can see what happened.

The examples assume you store models in `models/`. They use `--no-write` to skip the local Promptfoo database and `--output` to save a report on the runner.

Start with a local scan of the directory your pipeline will check. If the model uses a format that needs extra dependencies, [install the matching ModelAudit extras](./index.md#requirements) on both your machine and the runner.

```bash
npm install -g promptfoo
python -m pip install 'modelaudit==0.3.0'
promptfoo scan-model --list-scanners
promptfoo scan-model models/ --no-write --format json --output scan-results.json
```

The workflows below use Node.js 24 and Python 3.11. For repeatable builds, pin the Promptfoo version you tested and lock the Python dependencies in your CI environment. Record `promptfoo --version` and `modelaudit --version` in the job log so you can reproduce a result.

## Exit Codes

| ModelAudit exit code | What it means                                                               | What to do                                                                            |
| -------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `0`                  | The scan completed without security findings.                               | Confirm the scan covered the files you intend to deploy.                              |
| `1`                  | ModelAudit reported findings. Coverage may also be incomplete.              | Review the findings and check for skipped or failed checks.                           |
| `2`                  | An error prevented the scan from finishing, or the result was inconclusive. | Check for missing files, timeouts, and read errors. Fix the cause and rerun the scan. |

Promptfoo can also exit with `1` if it can't start ModelAudit. If your policy allows warnings, require a fresh report from this job before making an exception. Check scan coverage and review both [issues and failed checks](./usage.md#json-output-format) in JSON. A critical finding can appear only in a failed check, even if the SARIF report lists no results.

Use [jq](https://jqlang.org/) to review a report in the terminal. This command prints the scan status, the locations of warnings and critical issues, and any failed checks.

```bash
jq '{
  success, files_scanned, has_errors, incomplete_coverage,
  findings: [.issues[] | select(.severity == "warning" or .severity == "critical")
             | {severity, rule_code, location}],
  failures: [.checks[] | select(.status == "failed") | {name, severity, location}]
}' scan-results.json
```

A finding can appear in both arrays. Use the locations to investigate it and avoid adding the counts together.

## GitHub Actions

Save each workflow you use in a separate YAML file under `.github/workflows/`. Change `models/` to match your repository layout, including the `paths` filters that trigger the workflows.

### Scan Changed Model Files

This workflow scans files added, changed, or renamed under `models/` in a pull request. It passes the paths to ModelAudit together and saves one JSON report. For models split across multiple files, scan the whole model directory so the scanner can check all the shards.

```yaml
name: Model Security Scan

on:
  pull_request:
    types: [opened, synchronize, reopened]

jobs:
  scan-models:
    runs-on: ubuntu-latest
    permissions:
      contents: read

    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Set up Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '24'

      - name: Set up Python
        uses: actions/setup-python@v5
        with:
          python-version: '3.11'

      - name: Install Promptfoo and ModelAudit
        run: |
          npm install -g promptfoo
          pip install 'modelaudit==0.3.0'

      - name: Scan changed models
        shell: bash
        run: |
          git diff --name-only --diff-filter=ACMRT -z \
            "${{ github.event.pull_request.base.sha }}" HEAD -- models/ > "$RUNNER_TEMP/paths"
          mapfile -d '' -t files < "$RUNNER_TEMP/paths"
          if (( ${#files[@]} == 0 )); then
            echo "No model files changed"
            exit 0
          fi
          promptfoo scan-model "${files[@]}" --no-write --format json \
            --output "$RUNNER_TEMP/scan-results.json"

      - name: Upload scan results
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: model-scan-results
          path: ${{ runner.temp }}/scan-results.json
          if-no-files-found: ignore
```

The checkout includes the base commit so `git diff` can compare it with the proposed merge. The `-z` option and Bash array preserve filenames with spaces or newlines. If your project keeps models in several directories, add those paths after `--` in the diff command.

**Allowing warnings in a pull request**

The workflow above blocks on every nonzero exit. If your review policy allows warnings, replace the `promptfoo scan-model` command in the scan step with the following Bash snippet. It allows a warning only when the scanner reports a successful scan with no coverage gaps, failed checks, or critical issues. Review any skipped checks against the formats you expect the job to inspect.

```bash
report="$RUNNER_TEMP/scan-results.json"
if [[ -e "$report" || -L "$report" ]]; then
  echo "Expected a new scan report path" >&2
  exit 2
fi
status=0
promptfoo scan-model "${files[@]}" --no-write --format json \
  --output "$report" || status=$?

if (( status > 1 )); then
  exit "$status"
fi

jq -es --argjson status "$status" '
  length == 1 and (.[0] |
    .success == true and .has_errors == false and .incomplete_coverage == false and
    (.files_scanned | type == "number" and . > 0) and
    (.checks | type == "array") and .failed_checks == 0 and
    all(.checks[]; .status == "passed" or .status == "skipped") and
    (.issues | type == "array") and
    all(.issues[]; .severity == "warning" or .severity == "info" or .severity == "debug") and
    ($status == 0 or any(.issues[]; .severity == "warning"))
  )
' "$report" >/dev/null
```

The final `jq -e` command fails the step if the report is missing, contains invalid JSON, or violates the policy. Use a fresh report path for every run. A previous build's report could otherwise hide a failure to start the scanner.

### Upload to GitHub Advanced Security

Use `--no-write --format sarif` to send findings to GitHub Code Scanning. The upload step runs even when the scanner reports findings. The scan step still fails the job on any nonzero exit code.

```yaml
name: Model Security Scan with SARIF

on:
  push:
    branches: [main]
    paths:
      - 'models/**'
  pull_request:
    branches: [main]

jobs:
  scan-models:
    runs-on: ubuntu-latest
    permissions:
      security-events: write
      contents: read
      actions: read

    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false

      - name: Set up Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '24'

      - name: Set up Python
        uses: actions/setup-python@v5
        with:
          python-version: '3.11'

      - name: Install tools
        run: |
          npm install -g promptfoo
          pip install 'modelaudit==0.3.0'

      - name: Scan models directory
        run: |
          promptfoo scan-model models/ \
            --no-write \
            --format sarif \
            --output "$RUNNER_TEMP/modelaudit.sarif"

      - name: Upload SARIF to GitHub
        if: always()
        uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: ${{ runner.temp }}/modelaudit.sarif
          category: model-security
```

Open **Security → Code scanning** in the repository to review the uploaded results. The `security-events: write` permission lets the upload action submit the SARIF report. If your repository restricts that permission, save the report as a workflow artifact for review instead.

To compare findings across runs, download a trusted report from an earlier build to the runner's temporary directory. Replace the scan command with this one and keep the same upload step.

```bash
promptfoo scan-model models/ --no-write --format sarif \
  --sarif-baseline "$RUNNER_TEMP/previous.sarif" \
  --output "$RUNNER_TEMP/modelaudit.sarif"
```

The [SARIF baseline](./usage.md#sarif-output-format) labels current findings as `new`, `updated`, or `unchanged`. An unchanged finding still affects the exit code.

### Scheduled Security Scans

A scheduled scan can catch findings in unchanged files after a scanner update. This workflow runs every Sunday at 02:00 UTC and saves a JSON report and a CycloneDX software bill of materials (SBOM).

```yaml
name: Weekly Model Security Audit

on:
  schedule:
    - cron: '0 2 * * 0' # Sundays at 2 AM UTC
  workflow_dispatch:

jobs:
  weekly-scan:
    runs-on: ubuntu-latest
    permissions:
      contents: read

    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false

      - name: Set up Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '24'

      - name: Set up Python
        uses: actions/setup-python@v5
        with:
          python-version: '3.11'

      - name: Install tools
        run: |
          npm install -g promptfoo
          pip install 'modelaudit[all]==0.3.0'

      - name: Scan models and generate an SBOM
        run: |
          promptfoo scan-model models/ --no-write --strict \
            --format json --output scan_results.json --sbom sbom.json

      - name: Upload artifacts
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: weekly-audit-results
          path: |
            scan_results.json
            sbom.json
```

Download `weekly-audit-results` from the Actions run to review the findings and compare the [SBOM](./usage.md#software-bill-of-materials-sbom) against the files you plan to deploy. The `workflow_dispatch` trigger also lets you rerun the workflow after a dependency update.

If you track failed scans in GitHub Issues, add this job alongside `weekly-scan` under `jobs`. Only the notification job needs permission to open issues. The issue links to the run so the team can investigate without posting model contents or credentials in an issue.

```yaml
notify:
  needs: weekly-scan
  if: failure() && needs.weekly-scan.result == 'failure'
  runs-on: ubuntu-latest
  permissions:
    issues: write
  steps:
    - name: Open a review issue
      env:
        GH_TOKEN: ${{ github.token }}
        RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
      run: |
        gh issue create --repo "$GITHUB_REPOSITORY" \
          --title "Review failed weekly model scan" \
          --body "Check the scan log and available reports in $RUN_URL"
```

### Strict Mode for Production

In ModelAudit 0.3.0, `--strict` scans all file types, disables the cache and Hugging Face allowlist, and applies stricter license checks. Require this job to pass before deploying changes to `models/production/`.

```yaml
name: Production Model Validation

on:
  push:
    branches: [main]
    paths:
      - 'models/production/**'

jobs:
  strict-validation:
    runs-on: ubuntu-latest
    permissions:
      contents: read

    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false

      - name: Set up Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '24'

      - name: Set up Python
        uses: actions/setup-python@v5
        with:
          python-version: '3.11'

      - name: Install tools
        run: |
          npm install -g promptfoo
          pip install 'modelaudit[all]==0.3.0'

      - name: Strict security scan
        run: |
          promptfoo scan-model models/production/ --no-write \
            --strict \
            --format json \
            --output "$RUNNER_TEMP/results.json"

      - name: Upload the production scan report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: production-model-scan
          path: ${{ runner.temp }}/results.json
          if-no-files-found: error
```

To make deployment depend on the result, put `needs: strict-validation` on the deployment job in this workflow. Deploy the same files you scanned. If you fetch a model by a mutable name such as `latest`, it may point to a different version by the time the deployment starts.

## GitLab CI

Use `rules:changes` in `.gitlab-ci.yml` to scan the whole model directory when any file in it changes. GitLab keeps the report for 30 days, including on failed jobs.

```yaml
model-security-scan:
  stage: test
  image: node:24-bookworm
  rules:
    - changes:
        - models/**/*

  before_script:
    - apt-get update && apt-get install -y python3-venv
    - python3 -m venv /tmp/modelaudit
    - export PATH="/tmp/modelaudit/bin:$PATH"
    - pip install 'modelaudit==0.3.0'
    - npm install -g promptfoo

  script:
    - promptfoo scan-model models/ --no-write --format json --output scan-results.json

  artifacts:
    paths:
      - scan-results.json
    when: always
    expire_in: 30 days
```

For a large repository, you can scan just the changed files in merge request pipelines. Replace the job's `script` with the following block and set `GIT_DEPTH` to `"0"` so Git can read the merge request's base commit. Branch pipelines still scan the full directory. This variant uses Bash on the Node.js image above.

```yaml
variables:
  GIT_DEPTH: '0'
script:
  - |
    if [[ "$CI_PIPELINE_SOURCE" == "merge_request_event" ]]; then
      git diff --name-only --diff-filter=ACMRT -z \
        "$CI_MERGE_REQUEST_DIFF_BASE_SHA" "$CI_COMMIT_SHA" -- models/ > /tmp/model-paths
      mapfile -d '' -t files < /tmp/model-paths
      if (( ${#files[@]} == 0 )); then
        echo "No model files changed"
        exit 0
      fi
    else
      files=(models/)
    fi
    promptfoo scan-model "${files[@]}" --no-write --format json --output scan-results.json
```

## Jenkins

Install [Promptfoo and ModelAudit](./index.md#installation) on the Jenkins agent. Add a scan stage to your `Jenkinsfile` and archive the report in `post` so reviewers can inspect it after a failed build.

```groovy
pipeline {
    agent any

    stages {
        stage('Check tools') {
            steps {
                sh 'promptfoo --version'
                sh 'modelaudit --version'
            }
        }

        stage('Scan Models') {
            steps {
                script {
                    def status = sh(
                        script: 'promptfoo scan-model models/ --no-write --format json --output scan-results.json',
                        returnStatus: true
                    )
                    if (status == 1 && fileExists('scan-results.json')) {
                        error('Review the findings and scan coverage in scan-results.json')
                    }
                    if (status != 0) {
                        error("Model scan failed with status ${status}. Check the build log.")
                    }
                }
            }
        }
    }

    post {
        always {
            archiveArtifacts artifacts: 'scan-results.json', allowEmptyArchive: true
        }
    }
}
```

On agents that reuse workspaces, give each build its own clean checkout to keep older reports out of the archive. If you use a multibranch pipeline with reliable changelogs, add a `when` block to the scan stage to limit feature branch scans to changes under `models/`. This example still runs on every build of `main`.

```groovy
when {
    anyOf {
        branch 'main'
        changeset 'models/**'
    }
}
```

## CircleCI

This `.circleci/config.yml` job scans `models/` on `main` and `develop`. The `store_artifacts` step keeps a single JSON report for the whole directory.

```yaml
version: 2.1

jobs:
  model-scan:
    docker:
      - image: node:24-bookworm

    steps:
      - checkout

      - run:
          name: Install tools
          command: |
            apt-get update && apt-get install -y python3-venv
            python3 -m venv /tmp/modelaudit
            /tmp/modelaudit/bin/pip install 'modelaudit==0.3.0'
            npm install -g promptfoo

      - run:
          name: Scan models
          command: |
            export PATH="/tmp/modelaudit/bin:$PATH"
            promptfoo scan-model models/ --no-write --format json --output scan-results.json

      - store_artifacts:
          path: scan-results.json
          destination: model-scan-results

workflows:
  security:
    jobs:
      - model-scan:
          filters:
            branches:
              only:
                - main
                - develop
```

CircleCI starts each `run` step in a new shell. The scan step adds the virtual environment to `PATH` so Promptfoo can find ModelAudit. Open the job's **Artifacts** tab to download `model-scan-results`. Remove the branch filter if you also want results on feature branches.

## Best Practices

### Scan Strategy

| When to scan                | What to scan                                    | Why                                                                     |
| --------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------- |
| Pull request                | Changed model files and their related shards    | Give the author feedback before merging.                                |
| Merge to the default branch | The complete model directory                    | Check the merged configuration, weights, and supporting files together. |
| Scheduled job               | All deployed models                             | Check existing files with updated scanners and dependencies.            |
| Production deployment       | The exact artifact you'll load, with `--strict` | Stop deployment if a scan fails or reports findings.                    |

If you use Git LFS, fetch the model weights before scanning. By default, `actions/checkout` fetches LFS pointers. Enable LFS in the checkout step and retain `fetch-depth: 0` if you compare commits.

```yaml
- uses: actions/checkout@v4
  with:
    lfs: true
    fetch-depth: 0
    persist-credentials: false
```

### Performance

Scan a directory in one command to avoid starting a Python process for every file. If you run jobs in parallel, keep each model's shards together and give each job its own report path.

**Cache package downloads**

If your project uses `package-lock.json` and `requirements.txt`, put this step before installing the tools. Include the Node.js and Python versions in the key when your jobs use different runtimes.

```yaml
- name: Cache npm and pip downloads
  uses: actions/cache@v5
  with:
    path: |
      ~/.npm
      ~/.cache/pip
    key: ${{ runner.os }}-node24-py311-${{ hashFiles('**/package-lock.json', '**/requirements.txt') }}
```

**Scan independent models in parallel**

Use GNU `xargs` on a Linux runner to scan up to four independent pickle files at once. The script names each report after a hash of the path, so two different directories can both contain `model.pkl`. It fails if there are no matching files or if any scan exits nonzero.

```yaml
- name: Scan pickle files in parallel
  shell: bash
  run: |
    mkdir "$RUNNER_TEMP/reports"
    find models/ -type f -name '*.pkl' -print0 > "$RUNNER_TEMP/pickles"
    test -s "$RUNNER_TEMP/pickles"
    xargs -0 -n 1 -P 4 bash -c '
      id=$(printf "%s" "$1" | sha256sum | cut -d " " -f1)
      promptfoo scan-model "$1" --no-write --format json \
        --output "$RUNNER_TEMP/reports/$id.json"
    ' _ < "$RUNNER_TEMP/pickles"

- name: Upload per-file reports
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: pickle-scan-results
    path: ${{ runner.temp }}/reports/
```

### Security

Use read-only credentials to fetch models. Keep credentials out of untrusted pull request jobs. Restrict access to reports and logs, which can include file paths, model content, or credentials the scanner found.

A trusted scheduled job can use a GitHub Actions secret to read a gated Hugging Face repository. Scope the token to this step and rotate it if it appears in a report or build log.

```yaml
- name: Scan a private model
  env:
    HF_TOKEN: ${{ secrets.HF_TOKEN }}
  run: |
    promptfoo scan-model hf://your-org/private-model --no-write \
      --format json --output "$RUNNER_TEMP/private-model.json"
```

### Timeout Configuration

If the scan exceeds the default 300 seconds, set `--timeout` in seconds. Give the CI job enough additional time to install dependencies and upload results.

```yaml
- name: Scan large model
  timeout-minutes: 35
  run: |
    promptfoo scan-model large_model.bin --no-write \
      --timeout 1800 \
      --verbose \
      --format json \
      --output results.json
```

### Retry Logic

Retry a failed download if the registry was temporarily unavailable. If the scan found an issue, review the report before rerunning the job. A retry can overwrite the report you need to investigate.

This GitHub Actions step retries transient HTTP errors up to three times. It checks the downloaded model against a SHA-256 digest from your release process before running the scanner once. Set `MODEL_URL` and `MODEL_SHA256` as repository variables for a trusted release job.

```yaml
- name: Download and scan a release artifact
  env:
    MODEL_URL: ${{ vars.MODEL_URL }}
    MODEL_SHA256: ${{ vars.MODEL_SHA256 }}
  run: |
    cd "$RUNNER_TEMP"
    curl --fail --show-error --silent --retry 3 --proto '=https' \
      --output model.pkl -- "$MODEL_URL"
    printf '%s  model.pkl\n' "$MODEL_SHA256" | sha256sum --check -
    promptfoo scan-model model.pkl --no-write --format json --output results.json
```

### Notifications

Link to the failed job and its report. A job can fail because a model was unreadable or the scanner failed to start. Check the report before labeling a finding critical.

To notify Slack from a trusted workflow, store an incoming webhook URL as `SLACK_WEBHOOK`. Add the following step after the artifact upload. It sends the run URL and leaves the report in GitHub Actions.

```yaml
- name: Notify the model review channel
  if: failure()
  env:
    SLACK_WEBHOOK_URL: ${{ secrets.SLACK_WEBHOOK }}
    RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
  run: |
    jq -n --arg url "$RUN_URL" '{text: ("Model scan job failed. Review the run at " + $url)}' |
      curl --fail --silent --show-error --header 'Content-Type: application/json' \
        --data-binary @- "$SLACK_WEBHOOK_URL"
```

## Troubleshooting

### Verbose Output

If a job fails before writing a report, verify that both commands are on the runner's `PATH`. Run `modelaudit doctor --show-failed` to identify missing or incompatible dependencies. Use verbose output to see which files the scanner processed.

```bash
promptfoo --version
modelaudit --version
modelaudit doctor --show-failed
promptfoo scan-model models/ --no-write --verbose
```

### File Size Limits

In ModelAudit 0.3.0, `--max-size` sets both the per-file limit and the total scan limit.

```bash
promptfoo scan-model models/ --no-write --max-size 1GB
```

Two 700 MB shards can each fit under a 1 GB limit while the combined model exceeds it. Check available memory and disk space before raising the limit. This command gives the scanner 2 GB and ten minutes.

```bash
promptfoo scan-model models/ --no-write --max-size 2GB --timeout 600
```

### Dry Run

Use `--dry-run` to preview a Hugging Face download. ModelAudit 0.3.0 can still scan local files and directories with this flag.

```bash
promptfoo scan-model hf://microsoft/resnet-50 --no-write --dry-run
```

To save a machine-readable preview, add `--format json --output preview.json`. Keep previews separate from scan reports. A successful preview tells you what ModelAudit plans to download. Run the command again without `--dry-run` to inspect the model.

## Next Steps

- [ModelAudit overview](./index.md) covers installation, command options, and scan results.
- [Scanner reference](./scanners.md) lists format-specific checks and dependencies.
- [Advanced usage](./usage.md) covers registry authentication, remote storage, and output formats.
