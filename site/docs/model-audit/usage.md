---
title: ModelAudit Advanced Usage
sidebar_label: Advanced Usage
sidebar_position: 120
description: Fetch model artifacts from approved registries, run ModelAudit in CI, export scan findings, and distinguish local reports from shared or incomplete results.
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

Use these options to fetch model artifacts, select scanners, and export findings. Remote sources receive authentication appropriate to their service; scan results are stored locally and may be shared when Cloud is enabled. Pass `--no-share` for private scans and apply separate controls to ModelAudit telemetry, caches, and exported reports.

## Authentication and Configuration

ModelAudit uses environment variables for authentication with cloud services and model registries.

### Cloud & Artifact Registry Authentication

The examples use environment variables rather than command-line credential flags. Replace illustrative hosts only with destinations you have verified; environment variables can still be exposed through child processes or diagnostics.

#### HuggingFace

- `HF_TOKEN`: Your HuggingFace Hub token for accessing private models.

```bash
# Supply a scoped token through your approved secret mechanism
export HF_TOKEN=YOUR_SCOPED_TOKEN
promptfoo scan-model hf://your-org/private-model --no-share
```

#### JFrog Artifactory

- `JFROG_URL`: The base URL of your JFrog Artifactory instance.
- `JFROG_API_TOKEN` or `JFROG_ACCESS_TOKEN`: Your API or access token.

```bash
# Authenticate using an API token
export JFROG_URL="https://artifactory.example.invalid"
export JFROG_API_TOKEN="your-api-token"
promptfoo scan-model "https://artifactory.example.invalid/artifactory/repo/model.pkl" --no-share
```

#### MLflow Model Registry

- `MLFLOW_TRACKING_URI`: The URI of your MLflow tracking server.
- `MLFLOW_TRACKING_USERNAME` / `MLFLOW_TRACKING_PASSWORD`: Credentials for MLflow authentication.

```bash
# Authenticate with MLflow
export MLFLOW_TRACKING_URI="https://mlflow.example.invalid"
export MLFLOW_TRACKING_USERNAME="your-username"
export MLFLOW_TRACKING_PASSWORD="your-password"
promptfoo scan-model models:/model-name/version --no-share
```

#### Amazon S3

- `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_DEFAULT_REGION`: Standard AWS credentials.

AWS signing uses the secret key locally to produce a request signature; the request can carry the access-key ID, signature, and a session token when temporary credentials are used, but not the secret key itself as a request field. Verify the bucket, account, and endpoint, especially when overriding an S3-compatible endpoint.

```bash
export AWS_ACCESS_KEY_ID="your-access-key"
export AWS_SECRET_ACCESS_KEY="your-secret-key"
export AWS_DEFAULT_REGION="us-east-1"
promptfoo scan-model s3://YOUR_VERIFIED_BUCKET/model.pkl --no-share
```

#### Google Cloud Storage

- `GOOGLE_APPLICATION_CREDENTIALS`: Path to your service account key file.

```bash
export GOOGLE_APPLICATION_CREDENTIALS="/path/to/service-account-key.json"
promptfoo scan-model gs://YOUR_VERIFIED_BUCKET/model.pt --no-share
```

#### Cloudflare R2

- `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`: Your R2 credentials.
- `AWS_ENDPOINT_URL`: The S3-compatible endpoint for your R2 account.

```bash
export AWS_ACCESS_KEY_ID="your-r2-access-key"
export AWS_SECRET_ACCESS_KEY="your-r2-secret-key"
export AWS_ENDPOINT_URL="https://r2.example.invalid"
promptfoo scan-model r2://YOUR_VERIFIED_BUCKET/model.safetensors --no-share
```

### Migration from Deprecated Flags

The following CLI flags have been **removed** and replaced by environment variables. Attempting to use them will result in an error.

| Removed Flag           | Replacement Environment Variable     |
| ---------------------- | ------------------------------------ |
| `--jfrog-api-token`    | `JFROG_API_TOKEN`                    |
| `--jfrog-access-token` | `JFROG_ACCESS_TOKEN`                 |
| `--registry-uri`       | `JFROG_URL` or `MLFLOW_TRACKING_URI` |

Avoid credential-bearing CLI arguments because they can appear in shell history and process listings. Environment variables reduce that exposure but remain available to child processes and can still leak through logs or artifacts.

## Remote Model Scanning

ModelAudit can fetch artifacts from remote sources and scan the downloaded bytes. The registry or storage service receives the request, and downloads or caches may remain outside the result database.

### HuggingFace

Scan public or private models from the HuggingFace Hub.

```bash
# Public model
promptfoo scan-model https://huggingface.co/bert-base-uncased --no-share

# Private model (requires HF_TOKEN to be set)
promptfoo scan-model hf://your-org/private-model --no-share
```

### Cloud Storage (S3, GCS, R2)

Scan models stored in cloud buckets. See the [Authentication](#authentication-and-configuration) section for setup.

```bash
# Scan from S3
promptfoo scan-model s3://YOUR_VERIFIED_BUCKET/model.pkl --no-share

# Scan from Google Cloud Storage
promptfoo scan-model gs://YOUR_VERIFIED_BUCKET/model.pt --no-share

# Scan from Cloudflare R2
promptfoo scan-model r2://YOUR_VERIFIED_BUCKET/model.safetensors --no-share
```

### Model Registries (MLflow, JFrog)

Scan models from MLflow or JFrog Artifactory. See the [Authentication](#authentication-and-configuration) section for setup.

```bash
# Scan from MLflow
promptfoo scan-model models:/MyModel/Latest --no-share

# Scan from JFrog Artifactory
promptfoo scan-model "https://artifactory.example.invalid/artifactory/models/model.pkl" --no-share
```

### DVC Integration

ModelAudit automatically resolves DVC pointer files:

```bash
# Scans the actual model file referenced by the .dvc file
promptfoo scan-model model.pkl.dvc --no-share
```

## Configuration Options

ModelAudit's behavior can be customized through command-line options. While configuration files are not currently supported, you can achieve similar results using CLI flags:

```bash
# Set blacklist patterns
promptfoo scan-model models/ --no-share \
  --blacklist "deepseek" \
  --blacklist "qwen" \
  --blacklist "unsafe_model"

# Set resource limits
promptfoo scan-model models/ --no-share \
  --max-size 1GB \
  --timeout 600

# Combine multiple options
promptfoo scan-model models/ --no-share \
  --blacklist "suspicious_pattern" \
  --max-size 1GB \
  --timeout 600 \
  --verbose

# Enable strict mode for enhanced security validation
promptfoo scan-model model.pkl --strict --no-share

# Discover available scanner IDs and class names
promptfoo scan-model --list-scanners

# Run only selected scanners by ID
promptfoo scan-model models/ --scanners pickle,tf_savedmodel --no-share

# Repeat scanner-selection flags when that is clearer in scripts
promptfoo scan-model models/ --scanners pickle --scanners tf_savedmodel --no-share

# Exclude a scanner from the default scanner set
promptfoo scan-model models/ --exclude-scanner weight_distribution --no-share

# Strict mode with additional output options
promptfoo scan-model models/ --no-share \
  --strict \
  --no-write \
  --format sarif \
  --output security-scan.sarif
```

Use `--scanners` for focused triage scans. Use `--exclude-scanner` when the default scanner set is right except for a noisy or irrelevant scanner.

### Sharing Results

When Cloud is enabled, the Promptfoo wrapper shares stored audits by default. `--no-share` prevents that upload but still permits a local database record, downloaded artifacts, caches, and report files. `--no-write` instead delegates directly to ModelAudit and returns before Promptfoo database storage or sharing; ModelAudit telemetry, remote requests, and the wrapper's scanner-version update check remain separate.

```bash
# Results are automatically shared when cloud is enabled
promptfoo scan-model models/

# Explicitly enable sharing
promptfoo scan-model models/ --share

# Disable sharing for this scan
promptfoo scan-model models/ --no-share

# Disable sharing globally via environment variable
export PROMPTFOO_DISABLE_SHARING=true
promptfoo scan-model models/
```

## CI/CD Integration

### GitHub Actions

This workflow scans on a trusted push, writes a local report, and does not upload it. ModelAudit is not a sandbox; restrict the runner's credentials, filesystem, network, and resource access when scanning untrusted artifacts. Review package versions and scanner telemetry separately.

```yaml title=".github/workflows/model-security.yml"
name: Model Security Scan
on:
  push:
    paths:
      - 'models/**'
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
          python-version: '3.12'
      - name: Install reviewed scanner versions
        run: |
          npm install -g promptfoo@0.126.0
          python -m pip install 'modelaudit==0.2.59'
      - name: Scan without storing or sharing a Promptfoo audit
        run: promptfoo scan-model models/ --no-write --no-share --format sarif --output model-scan.sarif
```

A report can contain paths, model metadata, or embedded secrets. Add an artifact or SARIF upload only after choosing the recipient, access controls, and retention period.

### GitLab CI

For a Python-only runner, invoke the standalone scanner rather than assuming `npm` and `jq` are installed. This job retains the report only in its job workspace unless you separately configure artifacts:

```yaml title=".gitlab-ci.yml"
model_security_scan:
  stage: test
  image: python:3.12
  script:
    - python -m pip install 'modelaudit==0.2.59'
    - modelaudit scan models/ --format json --output scan-results.json
  rules:
    - changes:
        - models/**/*
```

### Pre-commit Hook

```yaml
# .pre-commit-config.yaml
repos:
  - repo: local
    hooks:
      - id: modelaudit
        name: ModelAudit
        entry: promptfoo scan-model --no-share --no-write
        language: system
        files: '\.(pkl|h5|pb|pt|pth|keras|hdf5|json|yaml|yml|zip|onnx|safetensors|bin|tflite|msgpack|pmml|joblib|npy|gguf|ggml)$'
        pass_filenames: true
```

## Programmatic Usage

Call the installed CLI from trusted Python code when you need a stable process boundary. Check the process status and report separately, and protect the output file. This example runs the standalone scanner, so Promptfoo's database and sharing flags do not apply; ModelAudit can still use its own telemetry or remote-source integrations.

```python
import os
import subprocess

os.umask(0o077)
result = subprocess.run(
    ["modelaudit", "scan", "path/to/model.pkl", "--format", "json", "--output", "scan-results.json"],
    check=False,
)
if result.returncode != 0:
    raise SystemExit("Model scan reported findings or did not complete; review scan-results.json")
```

## JSON Output Format

When using `--format json`, ModelAudit outputs structured results:

```bash
promptfoo scan-model model.pkl --no-share --format json --output results.json
```

The published [JSON Schema](/schemas/modelaudit/modelaudit-scan-result.schema.json) and [example result](/examples/modelaudit/modelaudit-scan-result.example.json) were generated from ModelAudit 0.2.54. Check compatibility with your installed version before using that schema as a strict validator.

The result includes scan statistics, scanned assets, file metadata, `issues`, and `checks`. Treat `issues` as findings. `checks` records performed checks and may include a failed check for the same finding, so do not count both arrays as separate findings.

Consumers should tolerate omitted optional fields and new scanner-specific fields, especially within `details` and `file_metadata`.

`success` describes scan completion, and `has_errors` describes operational errors; neither means that no findings exist. An asset's `risk_score` can default to zero even when the report contains findings. Inspect `issues`, failed or skipped `checks`, and scan completeness directly.

Use the standalone ModelAudit CLI to export the installed version's scanner catalog when you need the current scanner IDs and dependency metadata:

```bash
modelaudit scan --list-scanners --format json
```

## SARIF Output Format

Use `--no-write` to pass through ModelAudit's SARIF 2.1.0 output. Without it, the Promptfoo wrapper stores an audit and writes normalized JSON to an output path even when `--format sarif` was requested:

```bash
# Output raw ModelAudit SARIF to stdout
promptfoo scan-model model.pkl --no-write --no-share --format sarif

# Save SARIF to file
promptfoo scan-model model.pkl --no-write --format sarif --output results.sarif

# Scan multiple models with SARIF output
promptfoo scan-model models/ --no-write --format sarif --output scan-results.sarif
```

### SARIF Structure

The SARIF output includes:

- **Rules**: Unique security patterns detected (e.g., pickle issues, dangerous imports)
- **Results**: Individual findings with severity levels, locations, and fingerprints
- **Artifacts**: Information about scanned files including hashes
- **Tool Information**: ModelAudit version and capabilities
- **Invocation Details**: Command-line arguments and scan statistics

Example SARIF output structure:

```json
{
  "$schema": "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json",
  "version": "2.1.0",
  "runs": [
    {
      "tool": {
        "driver": {
          "name": "ModelAudit",
          "version": "0.2.3",
          "rules": [
            {
              "id": "MA-PICKLE-ISSUE",
              "name": "Pickle Security Issue",
              "defaultConfiguration": {
                "level": "error",
                "rank": 90.0
              }
            }
          ]
        }
      },
      "results": [
        {
          "ruleId": "MA-PICKLE-ISSUE",
          "level": "error",
          "message": {
            "text": "Suspicious module reference found: os.system"
          },
          "locations": [
            {
              "physicalLocation": {
                "artifactLocation": {
                  "uri": "model.pkl"
                }
              }
            }
          ]
        }
      ]
    }
  ]
}
```

### Severity Mapping

ModelAudit severities are mapped to SARIF levels:

- `CRITICAL` → `error`
- `WARNING` → `warning`
- `INFO` → `note`
- `DEBUG` → `none`

### Integration with Security Tools

The following snippets send reports to the named external service. Use them only after reviewing report contents, repository/project access, and retention:

#### GitHub Advanced Security

```yaml
# .github/workflows/security.yml
- name: Scan models
  id: scan
  continue-on-error: true
  run: promptfoo scan-model models/ --no-write --format sarif --output model-scan.sarif

- name: Upload SARIF to GitHub
  if: always()
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: model-scan.sarif
    category: model-security

- name: Fail if scan found issues or errors
  if: steps.scan.outcome == 'failure'
  run: exit 1
```

#### Azure DevOps

```yaml
# azure-pipelines.yml
- script: |
    promptfoo scan-model models/ --no-write --format sarif --output $(Build.ArtifactStagingDirectory)/model-scan.sarif
  displayName: 'Scan models'

- task: PublishSecurityAnalysisLogs@3
  inputs:
    ArtifactName: 'CodeAnalysisLogs'
    ArtifactType: 'Container'
    AllTools: false
    ToolLogsNotFoundAction: 'Standard'
```

#### VS Code SARIF Viewer

```bash
# Generate SARIF for local viewing
promptfoo scan-model . --no-write --format sarif --output scan.sarif

# Open in VS Code with SARIF Viewer extension
code scan.sarif
```

#### Static Analysis Platforms

Check whether the specific version of your analysis platform supports SARIF 2.1.0 import. Importing a report discloses its contents to that platform.

## Software Bill of Materials (SBOM)

Generate a CycloneDX SBOM with detected license metadata. That metadata needs separate review and does not establish license compliance:

```bash
promptfoo scan-model models/ --no-share --sbom model-sbom.json
```

The SBOM includes:

- Component information (files, types, sizes, checksums)
- License metadata (detected licenses, copyright holders)
- Risk scoring based on scan findings
- Model/dataset classification

## Troubleshooting

### Common Issues

1. **Missing Dependencies**

   ```
   Error: h5py not installed, cannot scan Keras H5 files
   ```

   Solution: Install the required dependencies:

   ```bash
   pip install h5py tensorflow
   ```

2. **Timeout Errors**

   ```
   Error: Scan timeout after 300 seconds
   ```

   Solution: Increase the timeout:

   ```bash
   promptfoo scan-model model.pkl --timeout 7200  # 2 hours for very large models
   ```

3. **File Size Limits**

   ```
   Warning: File too large to scan
   ```

   Solution: Increase the maximum file size:

   ```bash
   promptfoo scan-model model.pkl --max-size 3GB
   ```

4. **Unknown Format**

   ```
   Warning: Unknown or unhandled format
   ```

   Solution: Ensure the file is in a supported format.

## Extending ModelAudit

### Creating Custom Scanners

Custom scanners are trusted Python code running with the scanner process's privileges. Use the `BaseScanner` and registration API from the exact ModelAudit release you deploy; those internal interfaces and registry locations can change between versions. Keep reads bounded, report operational failures separately from findings, and avoid copying raw exceptions or artifact contents into reports.

Register and test the scanner in a reviewed ModelAudit package build. Confirm that its ID appears in the installed version's `modelaudit scan --list-scanners` output before selecting it in automation.
