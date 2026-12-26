---
title: ModelAudit - Static Security Scanner for ML Models
description: Scan machine learning models before loading them. Install ModelAudit, run a scan with Promptfoo, and interpret findings in JSON reports or the Promptfoo web app.
keywords:
  [
    model security,
    AI security,
    ML security scanning,
    static analysis,
    malicious model detection,
    pytorch security,
    tensorflow security,
    model vulnerability scanner,
  ]
sidebar_label: Overview
sidebar_position: 1
---

# Model Scanning

## Overview

[ModelAudit](https://github.com/promptfoo/modelaudit) is a static security scanner for machine learning models. Run `promptfoo scan-model` to inspect a file, a directory, or a model from a remote registry before you load it. Promptfoo saves the results for review in the [web interface](#web-interface).

```bash
promptfoo scan-model model.pkl
```

![ModelAudit findings in the terminal](/img/docs/modelaudit/modelaudit-result.png)

## Purpose

A pickle file can call Python functions when you load it. ModelAudit reads the pickle instructions and flags references to functions such as `builtins.eval`. You can then check where the reference came from before deciding whether to use the file.

The risks vary by format. A Keras model can include Python code in a Lambda layer. A PyTorch checkpoint can contain pickled objects inside a ZIP archive. A model repository can also include configuration files, scripts, or credentials that you would miss by scanning just the weights.

When you download a model with several files, scan the directory you plan to deploy. Check the list of scanned files and any errors before relying on a clean report. Static analysis can identify suspicious structures, but it can't predict how the model will behave on every input.

## Installation

ModelAudit 0.3.0 requires standard (GIL-enabled) CPython 3.11 through 3.15. If you pin `modelaudit-picklescan` separately, use version 0.2.x.

### Using Promptfoo

Install the [Promptfoo CLI](../installation.md) with npm and ModelAudit with pip. If you use a Python virtual environment, activate it in the same shell where you run Promptfoo.

```bash
npm install -g promptfoo
python -m pip install --upgrade modelaudit
promptfoo scan-model --list-scanners
```

Run `--list-scanners` to check that Promptfoo can find ModelAudit. If you see an installation error, run `python -m pip show modelaudit` and make sure the directory containing the `modelaudit` executable is on your `PATH`.

To try a local scan without downloading a model, create a small pickle file in an empty directory.

```bash
python -c "import pickle, pathlib; pathlib.Path('sample.pkl').write_bytes(pickle.dumps([0.1, 0.2]))"
promptfoo scan-model sample.pkl --no-share
```

You should see one scanned file and no security findings. Use `--no-share` to keep the saved report local when you're connected to Promptfoo Cloud.

### Standalone Installation

To run ModelAudit without Promptfoo, install the Python package and call `modelaudit scan` directly.

```bash
python -m pip install modelaudit
modelaudit scan model.pkl
```

Choose [optional dependencies](#requirements) for the formats you use. For example, run `python -m pip install 'modelaudit[h5,onnx]'` to inspect both Keras HDF5 and ONNX models.

:::note Model card triage

With `OPENAI_API_KEY` set, standalone ModelAudit 0.2.56 and later can send README or model card findings and excerpts to OpenAI for triage. Use `modelaudit scan model.pkl --no-triage` to disable this. Promptfoo withholds the key from ModelAudit in CLI and web scans.

:::

### Docker

The [ModelAudit image](https://github.com/promptfoo/modelaudit/pkgs/container/modelaudit) runs the standalone scanner. Mount the model read-only and make sure the container user (UID 10001) can read it.

```bash
docker pull ghcr.io/promptfoo/modelaudit:latest
docker run --rm --cap-drop=ALL --security-opt=no-new-privileges \
  -v "$PWD/model.pkl:/models/model.pkl:ro" \
  ghcr.io/promptfoo/modelaudit:latest /models/model.pkl
```

For reproducible scans, use a release tag such as `0.3.0` in place of `latest`. To scan a directory, use `-v "$PWD/models:/models:ro"` and pass `/models` as the scan path.

For extra framework support, build the variant you need from the [ModelAudit source](https://github.com/promptfoo/modelaudit).

```bash
git clone https://github.com/promptfoo/modelaudit.git
docker build -f modelaudit/Dockerfile.full -t modelaudit:full ./modelaudit
docker build -f modelaudit/Dockerfile.tensorflow -t modelaudit:tensorflow ./modelaudit
```

Use `modelaudit:full` or `modelaudit:tensorflow` in place of `ghcr.io/promptfoo/modelaudit:latest` in the run command.

## Usage

### Basic Command Structure

Pass one or more files, directories, or [remote sources](#remote-sources). ModelAudit downloads remote files as needed.

```bash
promptfoo scan-model [OPTIONS] PATH...
```

### Examples

**Scan local files.** Pass several paths in one command to get a single report. The directory scan includes subdirectories.

```bash
promptfoo scan-model model.pkl
promptfoo scan-model model.pkl model2.h5 models/
```

**Scan a remote model.** Preview the Hugging Face download with `--dry-run` before fetching the files. ModelAudit can still scan local paths with this flag.

```bash
promptfoo scan-model hf://microsoft/resnet-50 --no-write --dry-run
promptfoo scan-model hf://microsoft/resnet-50
promptfoo scan-model https://huggingface.co/microsoft/resnet-50
```

You can also pass a cloud storage URI or a model registry version. See [Authentication and Configuration](./usage.md#authentication-and-configuration) for private models and buckets.

```bash
promptfoo scan-model s3://my-bucket/model.pt
promptfoo scan-model gs://my-public-bucket/model.h5
promptfoo scan-model models:/MyModel/1
```

**Choose what to check.** The default scan selects scanners based on the files it finds. To investigate a specific format, use the scanner IDs from `--list-scanners`. A narrower scan can miss issues in other formats.

```bash
# Check only pickle files and TensorFlow SavedModels
promptfoo scan-model models/ --scanners pickle,tf_savedmodel

# Flag additional model names
promptfoo scan-model model.pkl --blacklist unsafe_model --blacklist unreviewed

# Limit the scan size and show which files the scanner processes
promptfoo scan-model models/ --max-size 1GB --verbose

# Include all file types and apply stricter license checks
promptfoo scan-model models/ --strict
```

**Save a report.** By default, Promptfoo saves the scan to its database and writes JSON if you specify `--output`. Use `--no-write` to get ModelAudit's output directly, including [SARIF](./usage.md#sarif-output-format) for code scanning tools.

```bash
# Keep a saved scan in Promptfoo and write a JSON copy
promptfoo scan-model model.pkl --format json --output results.json

# Write SARIF without saving a scan to the Promptfoo database
promptfoo scan-model model.pkl --no-write --format sarif --output results.sarif

# Generate a CycloneDX software bill of materials alongside the scan
promptfoo scan-model model.pkl --sbom model-sbom.json
```

### Options

| Option                  | Description                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `--blacklist`, `-b`     | Flag model names that match additional patterns                                        |
| `--format`, `-f`        | Select `text` (default), `json`, or `sarif` with `--no-write`                          |
| `--output`, `-o`        | Write the report to a file                                                             |
| `--sarif-baseline`      | Compare a previous report with `--no-write --format sarif`                             |
| `--timeout`, `-t`       | Set the scan timeout in seconds (default 300)                                          |
| `--verbose`, `-v`       | Show diagnostic details                                                                |
| `--max-size`            | Set file and total size limits, such as `500MB` or `1GB`                               |
| `--sbom`                | Write a CycloneDX software bill of materials                                           |
| `--strict`              | Scan all file types, bypass the cache and allowlist, and apply stricter license checks |
| `--dry-run`             | Preview supported remote downloads. Local files can still be scanned                   |
| `--scanners`            | Run only the named scanners                                                            |
| `--exclude-scanner`     | Omit a scanner from the default set                                                    |
| `--list-scanners`       | Print scanner IDs and class names                                                      |
| `--quiet`               | Suppress detection messages                                                            |
| `--progress`            | Show scan progress                                                                     |
| `--no-cache`            | Disable the scan cache                                                                 |
| `--no-write`            | Skip the Promptfoo database and pass through ModelAudit's output                       |
| `--name`                | Give a saved scan a name                                                               |
| `--share`, `--no-share` | [Control sharing](./usage.md#sharing-results) for a saved scan                         |
| `--force`               | Rescan a Hugging Face revision that Promptfoo has already scanned                      |
| `--stream`              | Scan downloaded files and delete them as each scan finishes                            |

## Web Interface

You can start a scan from the web app or open a report saved by the CLI.

1. Run `promptfoo view` from your project directory and open [the scan setup page](http://localhost:15500/model-audit/setup).
2. Add the model files or directories you want to scan. Promptfoo resolves relative paths from the **Current directory** shown in the path selector.
3. Open **Advanced Options** to set a timeout, limit the scan size, add name patterns, or include or exclude specific scanners.
4. Select **Start Security Scan** and follow the progress in the app.

![Choose model paths and scan options in Promptfoo](/img/docs/modelaudit/model-audit-setup.png)

Open [the latest report](http://localhost:15500/model-audit) or choose a saved scan from [scan history](http://localhost:15500/model-audits). Filter by severity to review critical findings first. Select **Files** to check which files were scanned, **Raw** to inspect the JSON, or **CSV** to download the issue list.

![ModelAudit report with findings grouped by severity](/img/docs/modelaudit/model-audit-results.png)

## Supported Formats

The table lists common formats. ModelAudit checks the file contents as well as the extension. For example, a `.bin` file can hold a PyTorch checkpoint or SafeTensors data. Run `promptfoo scan-model --list-scanners` for the full list of scanners in your installation, then check the [scanner reference](./scanners.md) for format-specific requirements.

### Model Formats

| Format                    | Extensions                                           | Description                                             |
| ------------------------- | ---------------------------------------------------- | ------------------------------------------------------- |
| **PyTorch**               | `.pt`, `.pth`, `.bin`                                | PyTorch model files and checkpoints                     |
| **TensorFlow SavedModel** | `.pb`, directories                                   | TensorFlow's standard model format                      |
| **TensorFlow Lite**       | `.tflite`                                            | Mobile-optimized TensorFlow models                      |
| **TensorRT**              | `.engine`, `.plan`                                   | NVIDIA GPU-optimized inference engines                  |
| **Keras**                 | `.h5`, `.keras`, `.hdf5`                             | Keras archives and HDF5 models                          |
| **ONNX**                  | `.onnx`                                              | Open Neural Network Exchange format                     |
| **SafeTensors**           | `.safetensors`                                       | Tensor data with a JSON header                          |
| **GGUF/GGML**             | `.gguf`, `.ggml`, `.ggmf`, `.ggjt`, `.ggla`, `.ggsa` | Quantized models (LLaMA, Mistral, etc.)                 |
| **Flax/JAX**              | `.msgpack`, `.flax`, `.orbax`, `.jax`                | JAX-based model formats                                 |
| **JAX Checkpoints**       | `.ckpt`, `.checkpoint`, `.orbax-checkpoint`          | JAX training checkpoints                                |
| **Pickle**                | `.pkl`, `.pickle`, `.dill`                           | Python serialization (includes Dill)                    |
| **Joblib**                | `.joblib`                                            | Scikit-learn and general ML serialization               |
| **NumPy**                 | `.npy`, `.npz`                                       | NumPy array storage formats                             |
| **PMML**                  | `.pmml`                                              | Predictive Model Markup Language (XML)                  |
| **ZIP Archives**          | `.zip`                                               | Compressed model archives with recursive scanning       |
| **Container Manifests**   | `.manifest`                                          | OCI/Docker layer scanning                               |
| **Binary Files**          | `.bin`                                               | Auto-detected format (PyTorch, ONNX, SafeTensors, etc.) |

### Remote Sources

| Source                   | URL Format                                           | Example                                                 |
| ------------------------ | ---------------------------------------------------- | ------------------------------------------------------- |
| **Hugging Face Hub**     | `https://huggingface.co/`, `https://hf.co/`, `hf://` | `hf://microsoft/resnet-50`                              |
| **Amazon S3**            | `s3://`                                              | `s3://my-bucket/model.pt`                               |
| **Google Cloud Storage** | `gs://`                                              | `gs://my-bucket/model.h5`                               |
| **Cloudflare R2**        | `r2://`                                              | `r2://my-bucket/model.safetensors`                      |
| **MLflow Registry**      | `models:/`                                           | `models:/MyModel/1`                                     |
| **JFrog Artifactory**    | `https://*.jfrog.io/`                                | `https://company.jfrog.io/artifactory/models/model.pkl` |
| **DVC**                  | `.dvc` pointers to local files                       | `model.pkl.dvc`                                         |

## Security Checks Performed

The checks depend on the format and the packages installed. Use this table to decide which parts of a finding to investigate.

| File or content                                            | Examples of what ModelAudit checks                                                                                            |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [Pickle](./scanners.md#pickle-scanner), Dill, and Joblib   | Dangerous function references, pickle instructions that can invoke them, nested payloads, and encoded strings that hide code  |
| TensorFlow and Keras                                       | Python callbacks in SavedModel graphs, Lambda layers, and deserialization settings in model configurations                    |
| TorchScript and ONNX                                       | Embedded scripts, custom operators, and references to external code or data                                                   |
| Model names and configuration                              | Names matching `--blacklist` patterns and settings that allow a loader to run code                                            |
| [PMML](./scanners.md#pmml-scanner)                         | XML declarations that can trigger entity expansion or access external resources                                               |
| Archives and container layers                              | Nested model files, executable files (PE, ELF, Mach-O), and unusually high compression ratios                                 |
| File headers and data                                      | Inconsistent file signatures, invalid offsets, and truncated data                                                             |
| Repository files and metadata                              | API keys, tokens, passwords, network addresses, and calls that open sockets                                                   |
| Licenses                                                   | License terms that may affect distribution or commercial use                                                                  |
| [Model weights](./scanners.md#weight-distribution-scanner) | Unusual weight distributions that warrant investigation. An anomaly alone doesn't establish that a model contains a backdoor. |

## Interpreting Results

A scan can report `success: true` and still find a critical issue. For example, ModelAudit 0.3.0 returned these fields when it found a reference to Python's `eval` function in a pickle.

```json
{
  "rule_code": "S104",
  "severity": "critical",
  "message": "Found dangerous global reference: builtins.eval",
  "location": "model.pkl (pos 29)",
  "details": {
    "opcode": "STACK_GLOBAL",
    "module": "builtins",
    "name": "eval",
    "position": 29
  },
  "why": "Direct access to builtin functions can be used to bypass restrictions or access dangerous functionality like eval/exec."
}
```

Here, `location` points to byte 29 in `model.pkl`. The `STACK_GLOBAL` instruction resolves `builtins.eval`, a function that can execute Python expressions. The reference alone doesn't show whether the loader calls the function. Check the [surrounding pickle instructions](./scanners.md#pickle-scanner) and ask the publisher how the model was serialized before loading it.

| Severity   | How to respond                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `critical` | Hold the model for review. For a dangerous function reference, ask the publisher for the source or a new export in a format that only stores tensors. |
| `warning`  | Check the context. For example, verify that a custom operator is expected and that you trust its implementation.                                      |
| `info`     | Use the detected format and other context to understand the checks that ran.                                                                          |
| `debug`    | Use `--verbose` to investigate how the scanner processed a file.                                                                                      |

A scan can also report a failed check without a corresponding issue. See [JSON Output Format](./usage.md#json-output-format) for an example of how to inspect failed checks.

## Integration in Workflows

Run the scan before loading or deploying the model. This shell step stops the job on warnings, critical findings, or scan errors and preserves the exit code for the CI runner.

```bash
status=0
promptfoo scan-model models/ --no-write --format json --output scan-results.json || status=$?
if [ "$status" -ne 0 ]; then
  echo "Model scan exited with $status. Review the log and scan-results.json if present." >&2
  exit "$status"
fi
```

Configure a separate step to upload the report even if the scan step fails. The [CI/CD guide](./ci-cd.md) includes complete workflows for GitHub Actions, GitLab CI, Jenkins, and CircleCI.

### Exit Codes

| ModelAudit exit code | Meaning                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `0`                  | The scan completed without warning or critical findings.                                                                 |
| `1`                  | ModelAudit found a warning or critical issue. Coverage can still be incomplete.                                          |
| `2`                  | ModelAudit hit an operational error or couldn't reach a verdict. Check for timeouts, unreadable files, or an empty scan. |

Promptfoo can also exit with `1` if it can't start ModelAudit. If your workflow allows some findings, require a valid report and check scan coverage before continuing. See [CI/CD Integration](./ci-cd.md) for examples.

## Requirements

The base package includes pickle and NumPy scanning, YAML parsing, and clients for Hugging Face, S3, and Google Cloud Storage. ModelAudit can inspect a TensorFlow SavedModel graph without installing the TensorFlow runtime.

Install optional packages in the same Python environment as ModelAudit. Choose the extras for the files or registries you use, or combine them in one command.

```bash
python -m pip install 'modelaudit[h5]'          # Keras HDF5 files
python -m pip install 'modelaudit[pytorch]'     # PyTorch
python -m pip install 'modelaudit[tensorflow]'  # Checkpoint variables on Python 3.11–3.12
python -m pip install 'modelaudit[onnx,safetensors]'
python -m pip install 'modelaudit[dill,joblib]'
python -m pip install 'modelaudit[mlflow]'      # MLflow registry
python -m pip install 'modelaudit[all]'         # Multiple frameworks and archive formats
```

`modelaudit[all]` installs most optional packages except the TensorFlow runtime and TensorRT. On Python 3.15 it also omits h5py. For HDF5 support on 3.15, install `modelaudit[all,h5]` with the HDF5 development libraries and a C compiler, or use Python 3.14 for prebuilt wheels.

### NumPy Compatibility

ModelAudit 0.3.0 uses NumPy 2.4 on Python 3.11 and NumPy 2.5 on Python 3.12 through 3.15. Run `modelaudit doctor --show-failed` to diagnose incompatible packages.

## See Also

- [Advanced Usage](./usage.md)
- [CI/CD Integration](./ci-cd.md)
- [Scanner Reference](./scanners.md)
