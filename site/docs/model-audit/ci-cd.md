---
sidebar_label: CI/CD
description: Run ModelAudit in CI with explicit scan status, restricted runners, optional result publishing, and separate controls for findings, artifacts, and sharing.
keywords:
  [
    modelaudit ci cd,
    github actions model scanning,
    gitlab ci model security,
    jenkins model scanning,
    circleci model security,
    automated model scanning,
    sarif integration,
    model security automation,
    production deployment gates,
    scheduled security scans,
    strict mode validation,
    exit codes,
    security pipeline integration,
    github code scanning,
    model scan workflow,
    continuous security,
    ml security automation,
    automated vulnerability scanning,
  ]
---

# CI/CD Integration

Run ModelAudit before deployment to collect findings about model artifacts. A scan can fail because it found suspicious evidence or because it could not complete. Treat both outcomes as a reason to stop and inspect the report; a clean exit does not establish that a model is safe.

The scanner is not a sandbox. Its parsers operate with the runner's privileges, and optional unsafe loading paths can deserialize content. Use an isolated, disposable runner for untrusted artifacts, without production credentials, writable deployments, or unnecessary network access. `--no-write` avoids the Promptfoo audit database, and `--no-share` prevents automatic Cloud sharing; neither suppresses logs, report files, ModelAudit telemetry, or remote downloads.

## Exit Codes

- **0**: The scan completed without reported findings.
- **1**: Findings were reported, or the wrapper encountered certain startup or termination failures.
- **2 or greater**: The scanner reported an operational or argument error.

Inspect the report's issues, failed or skipped checks, and completion status. Do not use exit code 1 as evidence that the scan completed successfully.

## GitHub Actions

### Scan Changed Model Files

The following job scans a fixed repository directory after a trusted push. It does not execute on pull requests or receive deployment credentials. To inspect pull-request artifacts, move the scan into a separately isolated runner and pass only verified regular files from the intended revision; do not give that job secrets or write permissions.

```yaml
name: Model artifact scan
on:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: actions/setup-node@v4
        with:
          node-version: '24'
      - uses: actions/setup-python@v5
        with:
          python-version: '3.11'
      - name: Install scan tools
        run: |
          npm install -g promptfoo
          python -m pip install modelaudit==0.2.59
      - name: Scan model artifacts
        run: promptfoo scan-model models/ --strict --no-write --no-share --format json --output modelaudit.json
```

Pin the Promptfoo package and action revisions to versions approved by your CI owner. The JSON report remains on the runner; add a publishing step only after reviewing its contents and destination.

### Upload to GitHub Advanced Security

To produce a SARIF file, change the scan command to:

```bash
promptfoo scan-model models/ --strict --no-write --no-share --format sarif --output modelaudit.sarif
```

Uploading SARIF sends findings to GitHub Code Scanning and requires `security-events: write`. Keep that permission in a separate, trusted publishing job if the scan handles untrusted artifacts. Inspect the SARIF for embedded paths, metadata, or secrets before upload; do not let an upload step turn a failed or incomplete scan into a passing gate.

### Scheduled Security Scans

Use a scheduled trigger on the same restricted job, for example:

```yaml
on:
  schedule:
    - cron: '0 2 * * 0'
  workflow_dispatch:
```

Set an artifact retention period and access policy if you publish reports. Avoid automatically copying raw finding messages into public issues or notifications.

### Strict Mode for Production

`--strict` asks the installed scanner to fail on warnings as well as higher-severity findings. Keep the scan command as a required step and gate deployment on its actual exit status. Review the installed release's strict-mode behavior and any skipped checks before setting policy.

## GitLab CI

Run the scan in a trusted image with Node and Python installed. This job keeps the report in the job workspace and does not upload it as an artifact:

```yaml
model-scan:
  stage: test
  image: your-approved-node-python-image
  script:
    - npm install -g promptfoo
    - python -m pip install modelaudit==0.2.59
    - promptfoo scan-model models/ --strict --no-write --no-share --format json --output modelaudit.json
```

Replace the image placeholder with an approved, pinned image. Restrict the job to trusted branches or use isolated runners without secrets for untrusted changes.

## Jenkins

On a restricted agent with the tools already installed:

```groovy
pipeline {
  agent { label 'isolated-model-scan' }
  stages {
    stage('Scan models') {
      steps {
        sh 'promptfoo scan-model models/ --strict --no-write --no-share --format json --output modelaudit.json'
      }
    }
  }
}
```

Configure the agent label in Jenkins. Add `archiveArtifacts` only when report access and retention are approved; an archive can contain sensitive findings even when Cloud sharing is disabled.

## CircleCI

Use a restricted image with the required runtimes:

```yaml
version: 2.1
jobs:
  model-scan:
    docker:
      - image: your-approved-node-python-image
    steps:
      - checkout
      - run: npm install -g promptfoo
      - run: python -m pip install modelaudit==0.2.59
      - run: promptfoo scan-model models/ --strict --no-write --no-share --format json --output modelaudit.json
workflows:
  scan:
    jobs:
      - model-scan
```

Replace the image placeholder with an approved, pinned image. Scanning a directory produces one report; concatenating several JSON documents into a single `.json` file does not produce valid JSON.

## Best Practices

### Scan Strategy

Choose the artifact revision, formats, scanner set, and completeness requirements before configuring the gate. Changed-file scans can miss dependencies or unchanged files included in the final deployable artifact; scan the assembled artifact separately when that distinction matters.

### Performance

Cache trusted tool dependencies if your CI policy permits it. Avoid reusing writable caches between untrusted and privileged jobs. Parallel scans increase CPU, disk, and memory use; benchmark with representative artifact sizes before setting concurrency.

### Security

Use synthetic artifacts first. Keep credentials out of untrusted scan jobs, restrict network and filesystem access, and review findings before sending them to an artifact store, issue tracker, or external service. Remote model repositories and package registries still receive requests independently of Promptfoo sharing settings.

### Timeout Configuration

```bash
promptfoo scan-model large_model.bin --timeout 1800 --no-write --no-share --format json --output modelaudit.json
```

A timeout is an incomplete scan, not a clean result. Avoid verbose output in routine CI because diagnostics can contain paths or model metadata.

### Retry Logic

Retry only operational failures after confirming that the previous process stopped. Repeated scans can repeat downloads, parser exposure, and telemetry. Do not retry findings until they disappear or overwrite the only failed report.

### Notifications

Send a static status and a link to an access-controlled job rather than raw finding content. A failed job may represent findings, an installation error, missing input, or an incomplete scan; label it accordingly.

## Troubleshooting

### Verbose Output

Use `--verbose` only in a restricted diagnostic session, and inspect logs before retaining or sharing them.

### File Size Limits

```bash
promptfoo scan-model models/ --max-size 1GB --no-write --no-share
```

Check whether files were skipped because of the limit.

### Dry Run

```bash
promptfoo scan-model models/ --dry-run --no-write --no-share
```

A dry run previews work; it does not scan files or produce evidence about their contents.

## Next Steps

- [Scanner Reference](./scanners.md) — checks and their limits
- [Advanced Usage](./usage.md) — remote sources and authentication
- [Overview](./index.md) — installation and basic scans
