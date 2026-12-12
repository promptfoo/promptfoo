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

## Exit Codes

| ModelAudit exit code | What it means                                                               | What to do                                                                            |
| -------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `0`                  | The scan completed without security findings.                               | Confirm the scan covered the files you intend to deploy.                              |
| `1`                  | ModelAudit reported findings. Coverage may also be incomplete.              | Review the findings and check for skipped or failed checks.                           |
| `2`                  | An error prevented the scan from finishing, or the result was inconclusive. | Check for missing files, timeouts, and read errors. Fix the cause and rerun the scan. |

Promptfoo can also exit with `1` if it can't start ModelAudit. If your policy allows warnings, require a fresh report from this job before making an exception. Check scan coverage and review both [issues and failed checks](./usage.md#json-output-format) in JSON. A critical finding can appear only in a failed check, even if the SARIF report lists no results.

## GitHub Actions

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
          pip install modelaudit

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

    steps:
      - uses: actions/checkout@v4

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
          pip install modelaudit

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

To compare the current findings with an earlier report, use a [SARIF baseline](./usage.md#sarif-output-format). An unchanged finding still affects the exit code.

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

    steps:
      - uses: actions/checkout@v4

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
          pip install 'modelaudit[all]'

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

    steps:
      - uses: actions/checkout@v4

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
          pip install 'modelaudit[all]'

      - name: Strict security scan
        run: |
          promptfoo scan-model models/production/ --no-write \
            --strict \
            --format json \
            --output results.json
```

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
    - pip install modelaudit
    - npm install -g promptfoo

  script:
    - promptfoo scan-model models/ --no-write --format json --output scan-results.json

  artifacts:
    paths:
      - scan-results.json
    when: always
    expire_in: 30 days
```

## Jenkins

Install [Promptfoo and ModelAudit](./index.md#installation) on the Jenkins agent. Add a scan stage to your `Jenkinsfile` and archive the report in `post` so reviewers can inspect it after a failed build.

```groovy
pipeline {
    agent any

    stages {
        stage('Scan Models') {
            steps {
                sh 'promptfoo scan-model models/ --no-write --format json --output scan-results.json'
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
            /tmp/modelaudit/bin/pip install modelaudit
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

## Best Practices

### Scan Strategy

Scan changed files on pull requests for quick feedback. Before deployment, scan the exact artifact you'll load. If you use Git LFS, fetch the model weights before scanning. By default, `actions/checkout` fetches LFS pointers. Set `lfs: true` to fetch the model files.

### Performance

Scan a directory in one command to avoid starting a Python process for every file. If you run jobs in parallel, keep each model's shards together and give each job its own report path.

### Security

Use read-only credentials to fetch models. Keep credentials out of untrusted pull request jobs. Restrict access to reports and logs, which can include file paths, model content, or credentials the scanner found.

### Timeout Configuration

If the scan exceeds the default 300 seconds, set `--timeout` in seconds. Give the CI job enough additional time to install dependencies and upload results.

```yaml
- name: Scan large model
  run: |
    promptfoo scan-model large_model.bin --no-write \
      --timeout 1800 \
      --verbose \
      --format json \
      --output results.json
```

### Retry Logic

Retry a failed download if the registry was temporarily unavailable. If the scan found an issue, review the report before rerunning the job. A retry can overwrite the report you need to investigate.

### Notifications

Link to the failed job and its report. A job can fail because a model was unreadable or the scanner failed to start. Check the report before labeling a finding critical.

## Troubleshooting

### Verbose Output

Use verbose output to see which files the scanner processed.

```bash
promptfoo scan-model models/ --no-write --verbose
```

### File Size Limits

In ModelAudit 0.3.0, `--max-size` sets both the per-file limit and the total scan limit.

```bash
promptfoo scan-model models/ --no-write --max-size 1GB
```

### Dry Run

Use `--dry-run` to preview a Hugging Face download. ModelAudit 0.3.0 can still scan local files and directories with this flag.

```bash
promptfoo scan-model hf://microsoft/resnet-50 --no-write --dry-run
```

## Next Steps

Check the [scanner reference](./scanners.md) for format-specific dependencies or [configure access to remote models](./usage.md).
