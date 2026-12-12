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

Use `promptfoo scan-model` to inspect a model before you load it. Promptfoo runs [ModelAudit](https://github.com/promptfoo/modelaudit), a static scanner for model files, and saves the report for review in the web app.

```bash
promptfoo scan-model model.pkl
```

![ModelAudit findings in the terminal](/img/docs/modelaudit/modelaudit-result.png)

## Purpose

A pickle file can call Python functions when you load it. ModelAudit reads the pickle instructions and flags references to functions such as `builtins.eval`. You can then check where the reference came from before deciding whether to use the file.

The checks depend on the file format and the scanners available in your environment. A clean report only covers what ModelAudit could inspect.

## Installation

ModelAudit 0.3.0 requires standard (GIL-enabled) CPython 3.11 through 3.15. If you pin `modelaudit-picklescan` separately, use version 0.2.x.

### Using Promptfoo

Install both CLIs in the environment where you run Promptfoo. Run `--list-scanners` to check that Promptfoo can find ModelAudit.

```bash
npm install -g promptfoo
python -m pip install --upgrade modelaudit
promptfoo scan-model --list-scanners
```

### Standalone Installation

To run ModelAudit without Promptfoo, install the Python package and call `modelaudit scan` directly.

```bash
python -m pip install modelaudit
modelaudit scan model.pkl
```

With `OPENAI_API_KEY` set, standalone ModelAudit 0.2.56 and later can send README or model card findings and excerpts to OpenAI for triage. Use `modelaudit scan model.pkl --no-triage` to disable this. Promptfoo withholds the key from ModelAudit in CLI and web scans.

### Docker

Mount the model read-only and make sure the container user (UID 10001) can read it.

```bash
docker run --rm --cap-drop=ALL --security-opt=no-new-privileges \
  -v "$PWD/model.pkl:/models/model.pkl:ro" \
  ghcr.io/promptfoo/modelaudit:latest /models/model.pkl
```

## Usage

### Basic Command Structure

Pass one or more files, directories, or [remote sources](#remote-sources). ModelAudit downloads remote files as needed.

```bash
promptfoo scan-model [OPTIONS] PATH...
```

### Examples

```bash
# Scan a checkpoint and a directory together
promptfoo scan-model model.pkl models/

# Preview a Hugging Face download before scanning
promptfoo scan-model hf://microsoft/resnet-50 --no-write --dry-run

# Save a copy of the report as JSON
promptfoo scan-model model.pkl --format json --output results.json

# Write SARIF for a code scanning tool
promptfoo scan-model model.pkl --no-write --format sarif --output results.sarif
```

By default, Promptfoo saves the scan to its database and writes JSON if you specify `--output`. Use `--no-write` to get ModelAudit's output directly. See [Advanced Usage](./usage.md) for authentication, scanner selection, and SARIF comparisons.

### Options

| Option              | Description                                                                            |
| ------------------- | -------------------------------------------------------------------------------------- |
| `--blacklist`, `-b` | Flag model names that match additional patterns                                        |
| `--format`, `-f`    | Select `text` (default), `json`, or `sarif` with `--no-write`                          |
| `--output`, `-o`    | Write the report to a file                                                             |
| `--sarif-baseline`  | Compare a previous report with `--no-write --format sarif`                             |
| `--timeout`, `-t`   | Set the scan timeout in seconds (default 300)                                          |
| `--verbose`, `-v`   | Show diagnostic details                                                                |
| `--max-size`        | Set file and total size limits, such as `500MB` or `1GB`                               |
| `--sbom`            | Write a CycloneDX software bill of materials                                           |
| `--strict`          | Scan all file types, bypass the cache and allowlist, and apply stricter license checks |
| `--dry-run`         | Preview supported remote downloads. Local files can still be scanned                   |
| `--scanners`        | Run only the named scanners                                                            |
| `--exclude-scanner` | Omit a scanner from the default set                                                    |
| `--list-scanners`   | Print scanner IDs and class names                                                      |
| `--quiet`           | Suppress detection messages                                                            |
| `--progress`        | Show scan progress                                                                     |
| `--no-cache`        | Disable the scan cache                                                                 |
| `--no-write`        | Skip the Promptfoo database and pass through ModelAudit's output                       |

## Web Interface

Run `promptfoo view` and open [the scan setup page](http://localhost:15500/model-audit/setup). Choose files or a directory, adjust the scan options, and start the scan.

![Choose model paths and scan options in Promptfoo](/img/docs/modelaudit/model-audit-setup.png)

Open [the latest report](http://localhost:15500/model-audit) to inspect the findings or [scan history](http://localhost:15500/model-audits) to revisit a saved scan.

![ModelAudit report with findings grouped by severity](/img/docs/modelaudit/model-audit-results.png)

## Supported Formats

The table lists common formats. Run `promptfoo scan-model --list-scanners` for the full list in your installation.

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

| File or content                          | Examples of what ModelAudit checks                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------- |
| Pickle, Dill, and Joblib                 | Calls to dangerous functions, nested payloads, and code hidden in encoded strings |
| TensorFlow, Keras, ONNX, and TorchScript | Operations, Lambda layers, or scripts that can run code                           |
| Archives and container layers            | Embedded executables and files that expand beyond scan limits                     |
| Model metadata and configuration         | Embedded credentials, network addresses, and license restrictions                 |
| Model weights                            | Unusual weight distributions that warrant closer inspection                       |

See the [scanner reference](./scanners.md) for the checks and limits of each scanner.

## Interpreting Results

A scan can report `success: true` and still find a critical issue. For example, ModelAudit 0.3.0 returned these fields when it found a reference to Python's `eval` function in a pickle.

```json
{
  "rule_code": "S104",
  "severity": "critical",
  "message": "Found dangerous global reference: builtins.eval"
}
```

Use the finding's `location` and `why` fields, when present, to investigate. Review critical findings before loading the model. Warnings flag potential issues that need context. Info and debug entries provide diagnostic details.

## Integration in Workflows

To stop a CI job on any finding or scan failure, run this command as a job step and let the runner propagate its exit code.

```bash
promptfoo scan-model models/ --no-write --format json --output scan-results.json
```

### Exit Codes

| ModelAudit exit code | Meaning                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `0`                  | The scan completed without warning or critical findings.                                                                 |
| `1`                  | ModelAudit found a warning or critical issue. Coverage can still be incomplete.                                          |
| `2`                  | ModelAudit hit an operational error or couldn't reach a verdict. Check for timeouts, unreadable files, or an empty scan. |

Promptfoo can also exit with `1` if it can't start ModelAudit. If your workflow allows some findings, require a valid report and check scan coverage before continuing. See [CI/CD Integration](./ci-cd.md) for examples.

## Requirements

Install the optional packages your models need in the same Python environment as ModelAudit.

```bash
python -m pip install 'modelaudit[h5]'          # Keras HDF5 files
python -m pip install 'modelaudit[pytorch]'     # PyTorch
python -m pip install 'modelaudit[tensorflow]'  # TensorFlow runtime on Python 3.11–3.12
python -m pip install 'modelaudit[mlflow]'      # MLflow registry
```

`modelaudit[all]` installs most optional packages except the TensorFlow runtime and TensorRT. On Python 3.15 it also omits h5py. For HDF5 support on 3.15, install `modelaudit[all,h5]` with the HDF5 development libraries and a C compiler, or use Python 3.14 for prebuilt wheels.

### NumPy Compatibility

ModelAudit 0.3.0 uses NumPy 2.4 on Python 3.11 and NumPy 2.5 on Python 3.12 through 3.15. Run `modelaudit doctor --show-failed` to diagnose incompatible packages.

## See Also

- [Advanced Usage](./usage.md)
- [CI/CD Integration](./ci-cd.md)
- [Scanner Reference](./scanners.md)
