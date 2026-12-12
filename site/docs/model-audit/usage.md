---
title: ModelAudit Advanced Usage
sidebar_label: Advanced Usage
sidebar_position: 120
description: Scan remote models with Promptfoo, configure access to private registries, and use ModelAudit to inspect JSON results or compare findings across SARIF reports.
keywords:
  [
    modelaudit,
    model scanning,
    cloud storage,
    remote model scanning,
    huggingface,
    s3 model scanning,
    gcs model scanning,
    mlflow,
    jfrog artifactory,
    dvc,
    model authentication,
    ci cd integration,
    github actions,
    gitlab ci,
    programmatic scanning,
    sarif output,
    sbom generation,
    custom scanners,
    model security automation,
  ]
---

# Advanced Usage

Use `promptfoo scan-model` with a remote URL to fetch and scan a model in one step. To process a report in another tool, choose [JSON](#json-output-format) for individual issues and checks or [SARIF](#sarif-output-format) to compare findings across scans.

## Authentication and Configuration

Set credentials in the environment where Promptfoo runs. In CI, use the runner's secret store. Avoid putting tokens in command arguments, which can appear in shell history and process listings.

### Cloud & Artifact Registry Authentication

Use credentials with read access to the model files. The settings depend on where you store the model.

#### HuggingFace

For private or gated repositories, set `HF_TOKEN` to a Hugging Face token with access to the repository.

#### JFrog Artifactory

Pass the full Artifactory URL and set `JFROG_API_TOKEN` or `JFROG_ACCESS_TOKEN`. For a custom domain, add the trusted hostname to `MODELAUDIT_JFROG_ALLOWED_HOSTS`. Only list hosts that may receive your credentials.

#### MLflow Model Registry

Install `modelaudit[mlflow]` and set `MLFLOW_TRACKING_URI`. If your tracking server uses basic authentication, set `MLFLOW_TRACKING_USERNAME` and `MLFLOW_TRACKING_PASSWORD`.

For remote artifacts, allow the underlying storage location. Use a comma-separated list of trusted URI prefixes. A registry identifier such as `models:/MyModel/1` does not identify the storage bucket.

```bash
export MLFLOW_TRACKING_URI="https://mlflow.example.com"
export MODELAUDIT_MLFLOW_ALLOWED_ARTIFACT_URIS="s3://my-bucket/models/"
```

#### Amazon S3

Use the AWS credentials available to the runner. If you use environment variables, set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_DEFAULT_REGION`. Temporary credentials also require `AWS_SESSION_TOKEN`.

#### Google Cloud Storage

ModelAudit 0.3.0 reads `gs://` URLs anonymously. For a private bucket, download the file with an authenticated Google Cloud CLI first.

```bash
gcloud storage cp gs://my-private-bucket/model.pt ./model.pt
promptfoo scan-model ./model.pt
```

#### Cloudflare R2

Set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` to your R2 credentials. For `r2://` URLs, set `AWS_ENDPOINT_URL` to your account's S3-compatible endpoint.

```bash
export AWS_ENDPOINT_URL="https://your-account.r2.cloudflarestorage.com"
```

### Migration from Deprecated Flags

Promptfoo rejects these flags. Update scripts that still pass them.

| Removed flag           | Replacement                                                                      |
| ---------------------- | -------------------------------------------------------------------------------- |
| `--jfrog-api-token`    | Set `JFROG_API_TOKEN`                                                            |
| `--jfrog-access-token` | Set `JFROG_ACCESS_TOKEN`                                                         |
| `--registry-uri`       | Set `MLFLOW_TRACKING_URI` for MLflow or pass the full JFrog URL as the scan path |

## Remote Model Scanning

Remote scans can download large files. Keep enough space for the model and any files the scanner extracts.

### HuggingFace

Use `--no-write --dry-run` to preview a Hugging Face download. Omit both flags to scan the model and save the results in Promptfoo. Local files can still be scanned with `--dry-run`.

```bash
promptfoo scan-model hf://microsoft/resnet-50 --no-write --dry-run
promptfoo scan-model hf://microsoft/resnet-50
promptfoo scan-model https://huggingface.co/your-org/private-model
```

### Cloud Storage (S3, GCS, R2)

```bash
promptfoo scan-model s3://my-bucket/model.pkl
promptfoo scan-model gs://my-public-bucket/model.pt
promptfoo scan-model r2://my-bucket/model.safetensors
```

### Model Registries (MLflow, JFrog)

```bash
promptfoo scan-model models:/MyModel/1
promptfoo scan-model https://company.jfrog.io/artifactory/models/model.pkl
```

### DVC Integration

Make sure the files listed in the DVC pointer are present locally. ModelAudit reports incomplete coverage if it can't resolve the outputs.

```bash
dvc pull model.pkl.dvc
promptfoo scan-model model.pkl.dvc
```

## Configuration Options

Start with the default scanners. To investigate a specific file type, list the scanner IDs and pass the ones you need to `--scanners`. You can separate IDs with commas or repeat the flag.

```bash
promptfoo scan-model --list-scanners
promptfoo scan-model models/ --scanners pickle,tf_savedmodel
promptfoo scan-model models/ --scanners pickle --scanners tf_savedmodel
```

To skip weight distribution analysis, exclude that scanner from the default set.

```bash
promptfoo scan-model models/ --exclude-scanner weight_distribution
```

To limit a scan to 1 GB and ten minutes, set both limits on the same command.

```bash
promptfoo scan-model models/ --max-size 1GB --timeout 600
```

To flag specific model names, repeat `--blacklist` for each pattern. See [all scan options](./index.md#options) for strict mode and reporting flags.

```bash
promptfoo scan-model models/ --blacklist unsafe_model --blacklist unreviewed
```

### Sharing Results

When Promptfoo Cloud is enabled, Promptfoo shares saved scans by default. Reports can include file paths, excerpts, and credentials found in the model. Use `--no-share` to keep a report local or set `PROMPTFOO_DISABLE_SHARING=true` to disable sharing across scans.

```bash
promptfoo scan-model models/ --no-share
```

Use `--share` to request a link when you have configured Promptfoo Cloud or a custom sharing server.

## CI/CD Integration

Run the scan before deployment and save the report even if the command fails. Check the [exit code](./ci-cd.md#exit-codes) and the report for findings and gaps in coverage.

### GitHub Actions

[Scan changed model files](./ci-cd.md#scan-changed-model-files) to review a pull request. For a model split across multiple files, scan the whole directory so ModelAudit can inspect the shards together.

### GitLab CI

The [GitLab CI job](./ci-cd.md#gitlab-ci) scans `models/` when a file in that directory changes and keeps the JSON report as a job artifact.

### Pre-commit Hook

Install both CLIs on your machine. This local hook passes staged model paths to Promptfoo and skips saving the results.

```yaml
# .pre-commit-config.yaml
repos:
  - repo: local
    hooks:
      - id: modelaudit
        name: ModelAudit
        entry: promptfoo scan-model --no-write
        language: system
        files: '\.(pkl|h5|pb|pt|pth|keras|hdf5|json|yaml|yml|zip|onnx|safetensors|bin|tflite|msgpack|pmml|joblib|npy|gguf|ggml)$'
        pass_filenames: true
```

## Programmatic Usage

Use the Python API to scan a local file or directory. This example prints issues and failed checks, then exits with the same status as the ModelAudit CLI.

```python
from modelaudit import scan_model_directory_or_file
from modelaudit.core_results import determine_exit_code

report = scan_model_directory_or_file("model.pkl", timeout=600)

for issue in report.issues:
    print(issue.severity.value, issue.location, issue.message)
for check in report.checks:
    if check.status.value == "failed":
        print(check.name, check.location, check.message)

raise SystemExit(determine_exit_code(report))
```

## JSON Output Format

Write a JSON report to inspect findings in a script.

```bash
promptfoo scan-model model.pkl --no-write --format json --output results.json
```

Review both `issues` and failed entries in `checks`. A warning or critical finding in either array can cause exit code `1`. The same finding can appear in both, so adding the counts can double-count it.

Check `files_scanned` and `has_errors` alongside the exit code. A report can have `success: true` and still contain critical findings. The [JSON schema](/schemas/modelaudit/modelaudit-scan-result.schema.json) and [example report](/examples/modelaudit/modelaudit-scan-result.example.json) show which fields are optional. Allow for scanner-specific fields in `details` and `file_metadata`.

To list the scanner IDs and dependencies in your installation, run `promptfoo scan-model --list-scanners --format json`.

## SARIF Output Format

Use `--no-write --format sarif` to get a SARIF 2.1.0 report. Without `--no-write`, Promptfoo saves the scan to its database and writes JSON to the output file.

```bash
promptfoo scan-model models/ --no-write --format sarif --output previous.sarif
```

With ModelAudit 0.3.0 or later, repeat the scan with `--sarif-baseline` to see which findings changed. Keep the paths and scanner options consistent. Moving a file can make an existing finding appear new.

```bash
promptfoo scan-model models/ --no-write --format sarif \
  --sarif-baseline previous.sarif --output current.sarif
```

Use a trusted local ModelAudit report with one run, no larger than 16 MiB. Keep both reports outside the scanned directory. An invalid baseline stops the scan with exit code `2`.

### SARIF Structure

Each entry in `runs[0].results` describes a finding. Match its `ruleId` to a rule in `runs[0].tool.driver.rules`. For example, here are selected fields from a second scan of a pickle file.

```json
{
  "ruleId": "S104",
  "level": "error",
  "message": { "text": "Found dangerous global reference: builtins.eval" },
  "baselineState": "unchanged"
}
```

| `baselineState` | How to read it                                         |
| --------------- | ------------------------------------------------------ |
| `new`           | ModelAudit couldn't match the finding to the baseline. |
| `updated`       | The finding matched, but details changed.              |
| `unchanged`     | The same finding appeared in both scans.               |

A scan with only unchanged critical findings still exits with `1`. If a finding disappears, check that the new scan covered the same files before treating it as resolved. ModelAudit records coverage in `runs[0].invocations[0].properties`. If the scan exits with `1` but SARIF has no results, inspect the failed checks in a JSON report. ModelAudit 0.3.0 builds SARIF results from `issues`.

### Severity Mapping

| ModelAudit severity | SARIF level |
| ------------------- | ----------- |
| `critical`          | `error`     |
| `warning`           | `warning`   |
| `info`              | `note`      |
| `debug`             | `none`      |

### Integration with Security Tools

#### GitHub Advanced Security

Use the [GitHub Actions SARIF workflow](./ci-cd.md#upload-to-github-advanced-security) to upload results even when the scan finds issues.

#### Azure DevOps

Save the report in the staging directory and publish it as a pipeline artifact so reviewers can download it after a failed scan.

```yaml
- script: |
    promptfoo scan-model models/ --no-write --format sarif \
      --output "$(Build.ArtifactStagingDirectory)/model-scan.sarif"
  displayName: Scan models

- publish: $(Build.ArtifactStagingDirectory)/model-scan.sarif
  artifact: model-scan
  condition: succeededOrFailed()
```

#### VS Code SARIF Viewer

Install the SARIF Viewer extension, then open the report in VS Code.

```bash
code current.sarif
```

#### Static Analysis Platforms

If your platform accepts SARIF 2.1.0, import the report and check that file locations resolve against the same checkout you scanned.

## Software Bill of Materials (SBOM)

Use `--sbom` to write a CycloneDX inventory alongside the scan report. It can include file sizes, license metadata, and hashes you can compare against the files you plan to deploy.

```bash
promptfoo scan-model models/ --no-write --format json \
  --output results.json --sbom model-sbom.json
```

## Troubleshooting

### Common Issues

| Symptom                               | What to check                                                                                                                                   |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A scanner can't load                  | Run `modelaudit doctor --show-failed` in the same environment as Promptfoo. For Keras HDF5 files, install `modelaudit[h5]`.                     |
| The scan times out                    | Check which file stalled with `--verbose`. If the model needs more than five minutes, try `--timeout 600`.                                      |
| A file exceeds the size limit         | Check the file size and the total size of the scan. In ModelAudit 0.3.0, `--max-size 3GB` sets both limits.                                     |
| ModelAudit doesn't recognize the file | Check the [supported formats](./scanners.md) and confirm you have the model itself. A Git LFS pointer can have the same extension as the model. |

## Extending ModelAudit

### Creating Custom Scanners

Add a scanner to the ModelAudit Python package if you need to inspect a format it doesn't recognize. Promptfoo runs the scanners registered in the installed package.

1. Subclass `BaseScanner` in `modelaudit/scanners/`. Check the file's signature in `can_handle()` so a shared extension doesn't send unrelated files to your parser.
2. Run the base class's path and size checks before parsing. Use `result.add_check()` to record what you tested and why a failure matters.
3. Register the scanner and its dependencies in `modelaudit/scanner_registry_metadata.py`. Test clean, suspicious, and malformed files, including files that share an extension with another format.
4. Install your modified package and check that `promptfoo scan-model --list-scanners` shows your scanner ID.

See the [ModelAudit scanner quickstart](https://github.com/promptfoo/modelaudit/blob/v0.3.0/docs/agents/new-scanner-quickstart.md) for a Python example and registration details.
