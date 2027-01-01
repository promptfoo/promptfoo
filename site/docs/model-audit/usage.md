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

After your [first scan](./index.md#using-promptfoo), you can [scan a remote model](#remote-model-scanning), [choose which scanners to run](#configuration-options), or [call ModelAudit from Python](#programmatic-usage).

For automated reviews, use [JSON](#json-output-format) to inspect issues and checks, [SARIF](#sarif-output-format) to compare findings across scans, or a [CycloneDX SBOM](#software-bill-of-materials-sbom) to record which files you scanned.

## Authentication and Configuration

Set credentials in the environment where Promptfoo runs. In CI, use the runner's secret store. Avoid putting tokens in command arguments, which can appear in shell history and process listings.

### Cloud & Artifact Registry Authentication

Give the scanner read access to the model files. The examples below use Bash and assume your secret manager or CI runner supplies the credentials.

#### HuggingFace

For private or gated repositories, set `HF_TOKEN` to a [Hugging Face access token](https://huggingface.co/settings/tokens) with read access. For a gated model, request access from the same account first.

In a local shell, you can read the token without displaying it or saving its value in your command history.

```bash
read -rs -p "Hugging Face token: " HF_TOKEN
export HF_TOKEN
promptfoo scan-model hf://your-org/private-model
```

With a ModelAudit version that supports revision selectors, use `"hf://your-org/model?revision=v1"` to scan a specific revision. Promptfoo uses the selected revision for metadata lookups, including Hugging Face `/resolve/<revision>/<file>` URLs.

#### JFrog Artifactory

Set `JFROG_API_TOKEN` or `JFROG_ACCESS_TOKEN` and pass the full HTTPS URL. ModelAudit 0.3.0 only sends credentials to hosts listed in `MODELAUDIT_JFROG_ALLOWED_HOSTS`. Include your hostname even if it ends in `.jfrog.io`.

```bash
export MODELAUDIT_JFROG_ALLOWED_HOSTS="company.jfrog.io"
promptfoo scan-model https://company.jfrog.io/artifactory/models/model.pkl
```

If Artifactory redirects downloads to a separate storage host, use `MODELAUDIT_JFROG_ALLOWED_REDIRECT_HOSTS` to permit that destination without forwarding your JFrog credentials.

#### MLflow Model Registry

Install `modelaudit[mlflow]` and set `MLFLOW_TRACKING_URI`. If your tracking server uses basic authentication, set `MLFLOW_TRACKING_USERNAME` and `MLFLOW_TRACKING_PASSWORD`.

For remote artifacts, allow the underlying storage location. Use a comma-separated list of trusted URI prefixes. A registry identifier such as `models:/MyModel/1` does not identify the storage bucket.

```bash
python -m pip install 'modelaudit[mlflow]'
export MLFLOW_TRACKING_URI="https://mlflow.example.com"
export MODELAUDIT_MLFLOW_ALLOWED_ARTIFACT_URIS="s3://my-bucket/models/"
promptfoo scan-model models:/MyModel/1
```

#### Amazon S3

Use the AWS credentials available to the runner. If you use environment variables, set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_DEFAULT_REGION`. Temporary credentials also require `AWS_SESSION_TOKEN`.

For example, use a named AWS profile on your workstation to scan a private object. The profile needs permission to read the object.

```bash
AWS_PROFILE=model-reader AWS_DEFAULT_REGION=us-east-1 \
  promptfoo scan-model s3://my-bucket/model.pkl
```

#### Google Cloud Storage

ModelAudit 0.3.0 reads `gs://` URLs anonymously. For a private bucket, download the file with an authenticated Google Cloud CLI first.

```bash
gcloud storage cp gs://my-private-bucket/model.pt ./model.pt
promptfoo scan-model ./model.pt
```

#### Cloudflare R2

Set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` to your R2 credentials. For `r2://` URLs, set the S3 endpoint for this command so later S3 scans still use AWS.

```bash
AWS_ENDPOINT_URL_S3="https://your-account.r2.cloudflarestorage.com" \
  promptfoo scan-model r2://my-bucket/model.safetensors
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

If your deployment uses a particular Hugging Face commit, set `COMMIT_SHA` to its full hash and scan that revision. Quoting the URL keeps the shell from treating `?` as a wildcard.

```bash
promptfoo scan-model "hf://microsoft/resnet-50?revision=$COMMIT_SHA" --no-write
```

### Cloud Storage (S3, GCS, R2)

Choose the URI for your provider. Configure [storage credentials](#authentication-and-configuration) in the same environment as the scan. For R2 you can also use the full account URL to specify the endpoint.

```bash
promptfoo scan-model s3://my-bucket/model.pkl
promptfoo scan-model gs://my-public-bucket/model.pt
promptfoo scan-model https://your-account.r2.cloudflarestorage.com/my-bucket/model.safetensors
```

### Model Registries (MLflow, JFrog)

Choose a specific MLflow version to reproduce a release scan. For Artifactory, pass a file URL to scan one model or the repository folder URL to include related files.

```bash
promptfoo scan-model models:/MyModel/1
promptfoo scan-model https://company.jfrog.io/artifactory/models/model.pkl
promptfoo scan-model https://company.jfrog.io/artifactory/models/
```

### DVC Integration

A `.dvc` file describes outputs tracked by [DVC](https://dvc.org/). ModelAudit resolves the pointer and scans the local files it references. Run `dvc pull` first if your checkout only contains the pointer. ModelAudit reports incomplete coverage if it can't resolve the outputs.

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

Combine options to match the resources available on a runner. This scan limits individual files and the total scan to 1 GB, sets a ten-minute timeout, and prints diagnostic messages. Repeat `--blacklist` to flag additional model names.

```bash
promptfoo scan-model models/ \
  --blacklist unsafe_model --blacklist unreviewed \
  --max-size 1GB --timeout 600 --verbose
```

Use `--strict` when you want to include all file types, bypass the cache and Hugging Face allowlist, and apply stricter license checks. You can combine it with an [output format](./index.md#options) for CI.

```bash
promptfoo scan-model models/ --strict --no-write \
  --format sarif --output security-scan.sarif
```

### Sharing Results

When Promptfoo Cloud is enabled, Promptfoo shares saved scans by default. Reports can include file paths, excerpts, and credentials found in the model. Review a report locally before you share sensitive results.

```bash
# Save a named report locally and open it in the web app
promptfoo scan-model models/ --name "Release candidate" --no-share
promptfoo view

# Request a link using Promptfoo Cloud or your configured sharing server
promptfoo scan-model models/ --share

# Disable sharing for all scans in this shell
export PROMPTFOO_DISABLE_SHARING=true
```

For a local report file without a database entry, use `--no-write --format json --output results.json`. The `--no-write` flag still allows ModelAudit to write report and SBOM files.

## CI/CD Integration

Run the scan before deployment and save the report even if the command fails. Check the [exit code](./ci-cd.md#exit-codes) and the report for findings and gaps in coverage.

### GitHub Actions

For a pull request, [scan changed model files](./ci-cd.md#scan-changed-model-files). If a model spans several files, scan the whole directory so ModelAudit can inspect the shards together.

To add a directory scan to an existing workflow, place these steps after checkout and [installation](./index.md#installation). The upload runs even if the scan reports a finding, so you can download the JSON report from the workflow run.

```yaml
- name: Scan models
  run: |
    promptfoo scan-model models/ --no-write --format json \
      --output "$RUNNER_TEMP/scan-results.json"

- name: Keep the scan report
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: model-scan
    path: ${{ runner.temp }}/scan-results.json
```

### GitLab CI

The [complete GitLab CI job](./ci-cd.md#gitlab-ci) installs both CLIs and scans `models/` when a file in that directory changes. If your runner already has the tools, add this job to `.gitlab-ci.yml` to scan every pipeline and retain the report for a week.

```yaml
model_security_scan:
  stage: test
  script:
    - promptfoo scan-model models/ --no-write --format json --output scan-results.json
  artifacts:
    when: always
    expire_in: 1 week
    paths:
      - scan-results.json
```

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

After you save the hook in `.pre-commit-config.yaml`, run `pre-commit install`. To test it against a tracked file without making a commit, run `pre-commit run modelaudit --files model.pkl`.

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

For a directory scan, pass the resource limits in bytes. You can set separate limits for a single file and the whole directory in Python. The CLI's `--max-size` sets both to the same value.

```python
from modelaudit import scan_model_directory_or_file
from modelaudit.core_results import determine_exit_code

report = scan_model_directory_or_file(
    "models/",
    blacklist_patterns=["unsafe_model", "unreviewed"],
    max_file_size=1024**3,        # 1 GiB per file
    max_total_size=4 * 1024**3,   # 4 GiB across all files
    timeout=600,
)
print(f"Files scanned: {report.files_scanned}, failed checks: {report.failed_checks}")
raise SystemExit(determine_exit_code(report))
```

To inspect a Hugging Face repository in Python, download a snapshot to a new directory and pass the local path to ModelAudit. Set `COMMIT_SHA` to the revision you intend to deploy. The temporary directory is removed when the scan finishes.

```python
import os
from tempfile import TemporaryDirectory

from huggingface_hub import snapshot_download
from modelaudit import scan_model_directory_or_file
from modelaudit.core_results import determine_exit_code

with TemporaryDirectory() as directory:
    path = snapshot_download(
        repo_id="microsoft/resnet-50",
        revision=os.environ["COMMIT_SHA"],
        local_dir=directory,
    )
    report = scan_model_directory_or_file(path)
    print(report.files_scanned, report.issues)
    raise SystemExit(determine_exit_code(report))
```

## JSON Output Format

Write a JSON report to inspect findings in a script.

```bash
promptfoo scan-model model.pkl --no-write --format json --output results.json
```

Review both `issues` and failed entries in `checks`. A warning or critical finding in either array can cause exit code `1`. The same finding can appear in both, so adding the counts can double-count it.

Check `files_scanned` and `has_errors` alongside the exit code. A report can have `success: true` and still contain critical findings. The [JSON schema](/schemas/modelaudit/modelaudit-scan-result.schema.json) and [example report](/examples/modelaudit/modelaudit-scan-result.example.json) show which fields are optional. Allow for scanner-specific fields in `details` and `file_metadata`.

For example, use [jq](https://jqlang.org/) to extract the scan summary and print the rule, severity, and location of each failed check.

```bash
jq '{files_scanned, success, has_errors, incomplete_coverage}' results.json
jq '.checks[]? | select(.status == "failed") | {rule_code, severity, location, message}' results.json
```

The [pickle example](./index.md#interpreting-results) produces a failed check with rule `S104`. If `incomplete_coverage` is true, check which files or checks were skipped before deciding whether to accept the model.

To list the scanner IDs and dependencies in your installation, export the catalog with either CLI.

```bash
promptfoo scan-model --list-scanners --format json
modelaudit scan --list-scanners --format json
```

## SARIF Output Format

Use `--no-write --format sarif` to get a SARIF 2.1.0 report. Without `--no-write`, Promptfoo saves the scan to its database and writes JSON to the output file.

```bash
# Print a single model's SARIF report to stdout
promptfoo scan-model model.pkl --no-write --format sarif

# Save a baseline for all models in the directory
promptfoo scan-model models/ --no-write --format sarif --output previous.sarif
```

With ModelAudit 0.3.0 or later, repeat the scan with `--sarif-baseline` to see which findings changed. Run `promptfoo scan-model --help` to check that your Promptfoo version supports this flag. Keep the paths and scanner options consistent. Moving a file can make an existing finding appear new.

```bash
promptfoo scan-model models/ --no-write --format sarif \
  --sarif-baseline previous.sarif --output current.sarif
```

Use a trusted local ModelAudit report with one run, no larger than 16 MiB. Keep both reports outside the scanned directory. An invalid baseline stops the scan with exit code `2`.

### SARIF Structure

A SARIF report contains a `runs` array. ModelAudit writes a single run. Use these fields to connect a result to the rule, file, and scanner that produced it.

| Field under `runs[0]` | What it tells you                                                                |
| --------------------- | -------------------------------------------------------------------------------- |
| `tool.driver`         | ModelAudit version and rule definitions, including the explanation for each rule |
| `results`             | Findings with rule IDs, severity levels, locations, and fingerprints             |
| `artifacts`           | Scanned file paths, sizes, and hashes when available                             |
| `invocations[0]`      | Exit code, scan arguments, and coverage information                              |
| `properties`          | Total, passed, and failed check counts                                           |

For example, this excerpt shows the same pickle finding in a second scan. Match `ruleId` to the `id` in `tool.driver.rules` to get the rule description.

```json
{
  "version": "2.1.0",
  "runs": [
    {
      "tool": {
        "driver": {
          "name": "ModelAudit",
          "version": "0.3.0",
          "rules": [
            {
              "id": "S104",
              "name": "Pickle Check",
              "shortDescription": { "text": "Code execution vulnerability" }
            }
          ]
        }
      },
      "results": [
        {
          "ruleId": "S104",
          "level": "error",
          "message": { "text": "Found dangerous global reference: builtins.eval" },
          "baselineState": "unchanged"
        }
      ]
    }
  ]
}
```

To review new and updated results, filter the current report with `jq`. Keep the complete report for the coverage and exit code checks.

```bash
jq '.runs[0].results[] | select(.baselineState == "new" or .baselineState == "updated")' current.sarif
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

In an existing GitHub Actions job with `contents: read` and `security-events: write`, add these steps after installing both CLIs. The upload runs even if ModelAudit reports findings. The scan step still fails the job on a nonzero exit. See the [full SARIF workflow](./ci-cd.md#upload-to-github-advanced-security) for setup.

```yaml
- name: Scan models
  run: |
    promptfoo scan-model models/ --no-write --format sarif \
      --output "$RUNNER_TEMP/model-scan.sarif"

- name: Upload SARIF to GitHub
  if: always()
  uses: github/codeql-action/upload-sarif@v4
  with:
    sarif_file: ${{ runner.temp }}/model-scan.sarif
    category: model-security
```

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
promptfoo scan-model models/ --no-write --format sarif --output scan.sarif
code scan.sarif
```

#### Static Analysis Platforms

If your platform accepts SARIF 2.1.0, import the report and check that file locations resolve against the same checkout you scanned. For example, pass `-Dsonar.sarifReportPaths=scan.sarif` to SonarScanner when you run a SonarQube analysis. Keep the scan's exit code as a separate CI check because an importer may omit results it can't associate with a source file.

## Software Bill of Materials (SBOM)

Use `--sbom` to write a CycloneDX inventory alongside the scan report. It can include file sizes, license metadata, and hashes you can compare against the files you plan to deploy.

```bash
promptfoo scan-model models/ --no-write --format json \
  --output results.json --sbom model-sbom.json
```

Each entry in `components` represents an item in the inventory. Look for the component's name, type, and hashes, plus any license information the scanner found. The `properties` array can include the file size, scanner version, model classification, and a risk score. Use the scan report for the actual findings.

For example, extract a list of filenames and SHA-256 hashes to compare with your release manifest.

```bash
jq -r '.components[] | .name as $file | .hashes[]? |
  select(.alg == "SHA-256") | [$file, .content] | @tsv' model-sbom.json
```

## Troubleshooting

### Common Issues

| Symptom                               | What to check                                                                                                                                   |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A scanner can't load                  | Run `modelaudit doctor --show-failed` in the same environment as Promptfoo. For Keras HDF5 files, install `modelaudit[h5]`.                     |
| The scan times out                    | Check which file stalled with `--verbose`. If the model needs more than five minutes, try `--timeout 600`.                                      |
| A file exceeds the size limit         | Check the file size and the total size of the scan. In ModelAudit 0.3.0, `--max-size 3GB` sets both limits.                                     |
| ModelAudit doesn't recognize the file | Check the [supported formats](./scanners.md) and confirm you have the model itself. A Git LFS pointer can have the same extension as the model. |

If you see an installation or import error, compare the Python environment with the scanner catalog before changing the model or its dependencies.

```bash
python -m pip show modelaudit
modelaudit doctor --show-failed
promptfoo scan-model --list-scanners
```

For a large checkpoint, rerun the scan with a longer timeout and an explicit size limit. Check available disk space before increasing the limit for remote models or compressed archives.

```bash
promptfoo scan-model model.pkl --no-write --verbose --timeout 7200 --max-size 3GB
```

If a scan returns `1` with an empty SARIF report, run it again with [JSON output](#json-output-format) to inspect failed checks. For a missing or invalid SARIF baseline, verify that the previous report is readable, contains a single ModelAudit run, and fits the 16 MiB limit.

## Extending ModelAudit

### Creating Custom Scanners

Add a scanner to the ModelAudit Python package if you need to inspect a format it doesn't recognize. Promptfoo runs the scanners registered in the installed package.

Suppose your team's `.demo` format starts with the four bytes `DEMO` followed by a flags byte. Bit 0 allows the loader to run a custom initialization hook. This scanner checks that flag without loading the model.

In a checkout of ModelAudit 0.3.0, create `modelaudit/scanners/demo_scanner.py`. The scanner reads just the header and uses the base class's path and size checks before inspecting it.

```python title="modelaudit/scanners/demo_scanner.py"
from pathlib import Path
from typing import ClassVar

from modelaudit.scanners.base import BaseScanner, IssueSeverity, ScanResult


class DemoScanner(BaseScanner):
    name = "demo"
    description = "Checks whether a demo model enables initialization hooks"
    supported_extensions: ClassVar[list[str]] = [".demo"]

    @classmethod
    def can_handle(cls, path: str) -> bool:
        file = Path(path)
        if file.suffix.lower() != ".demo" or not file.is_file():
            return False
        try:
            with file.open("rb") as stream:
                return stream.read(4) == b"DEMO"
        except OSError:
            return False

    def scan(self, path: str) -> ScanResult:
        result = self._create_scan_result_after_preflight(path)
        if not result.success:
            return result

        try:
            with open(path, "rb") as stream:
                header = stream.read(5)
            if len(header) != 5 or header[:4] != b"DEMO":
                raise ValueError("Missing or invalid demo header")
        except (OSError, ValueError) as error:
            result.add_check("Demo header", False, str(error), location=path)
            result.finish(success=False)
            return result

        enabled = bool(header[4] & 1)
        result.add_check(
            name="Initialization hook",
            passed=not enabled,
            message="Hook enabled" if enabled else "Hook disabled",
            severity=IssueSeverity.WARNING,
            location=path,
            why="An enabled hook lets the loader run custom code.",
        )
        result.bytes_scanned = len(header)
        result.finish(success=True)
        return result
```

Add an entry to the dictionary passed to `_with_scanner_defaults` in `modelaudit/scanner_registry_metadata.py`. The ID `demo` maps to the module `modelaudit.scanners.demo_scanner` by convention.

```python
"demo": {
    "class": "DemoScanner",
    "description": "Checks whether a demo model enables initialization hooks",
    "extensions": [".demo"],
    "priority": 12,
},
```

From the root of the ModelAudit checkout, install your modified package in a virtual environment with `python -m pip install -e .`. In a new directory with that environment active, check that Promptfoo lists the new scanner and create three test files. Run the scan commands individually so a nonzero exit doesn't interrupt the remaining tests.

```bash
promptfoo scan-model --list-scanners
printf 'DEMO\000' > clean.demo
printf 'DEMO\001' > hook.demo
printf 'DEMO' > truncated.demo
promptfoo scan-model clean.demo --no-write --scanners demo
promptfoo scan-model hook.demo --no-write --scanners demo
promptfoo scan-model truncated.demo --no-write --scanners demo
```

Expect exit code `0` for `clean.demo`. Both `hook.demo` and `truncated.demo` return `1`. Look for the `Initialization hook` warning on the second file and a failed `Demo header` check on the third. Also test a file with the wrong signature to make sure `can_handle()` declines it.

See the [ModelAudit scanner quickstart](https://github.com/promptfoo/modelaudit/blob/v0.3.0/docs/agents/new-scanner-quickstart.md) for a Python example and registration details.
