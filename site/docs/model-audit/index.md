---
title: ModelAudit - Static Security Scanner for ML Models
description: Inspect model files for suspicious structure, serialization, code references, and other static findings; review scanner limits, local storage, and sharing.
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

`promptfoo scan-model` runs the separately installed ModelAudit scanner on model artifacts. Static checks flag structures or patterns that may warrant review; they do not prove malicious intent, absence of threats, or safety when a model is loaded. Remote artifacts must be fetched before their bytes can be inspected.

:::warning Scanner trust boundary

ModelAudit is not a sandbox. Its parsers run with the scanner process's OS privileges, and optional unsafe or trusted-loader paths can deserialize model content. Scan untrusted artifacts in a restricted environment. Reports can contain sensitive metadata or embedded secrets; Cloud-enabled scans share results by default unless you pass `--no-share`. ModelAudit may also have its own telemetry or remote-source behavior, separate from Promptfoo settings.

:::

![Historical ModelAudit scan result with findings listed by severity](/img/docs/modelaudit/modelaudit-result.png)

Promptfoo also includes a UI that allows you to set up a scan:

![Promptfoo ModelAudit setup form for selecting a local artifact](/img/docs/modelaudit/model-audit-setup.png)

And displays the results:

![Historical Promptfoo ModelAudit result view showing scan findings](/img/docs/modelaudit/model-audit-results.png)

## Purpose

AI/ML models can introduce security risks through:

- Malicious code embedded in pickled models
- Suspicious TensorFlow operations
- Potentially unsafe Keras Lambda layers
- Dangerous pickle opcodes
- Encoded payloads hidden in model structures
- Risky configurations in model architectures
- Malicious content in ZIP archives
- Embedded executables in binary model files
- Hidden credentials (API keys, tokens, passwords)
- Network communication patterns (URLs, IPs, sockets)
- JIT/Script execution in TorchScript and ONNX models

Treat these as checks for suspicious evidence, then verify findings in the relevant runtime and deployment context.

## Installation

ModelAudit 0.2.55 supports Python 3.10 through 3.14. For Python 3.14, use standard (GIL-enabled) CPython.

### Using Promptfoo

The easiest way to use ModelAudit is through Promptfoo:

```bash
# Install Promptfoo globally
npm install -g promptfoo

# Install modelaudit dependency
pip install modelaudit
```

### Standalone Installation

You can also install ModelAudit directly:

```bash
# Basic installation
pip install modelaudit

# With optional dependencies for specific model formats
pip install modelaudit[tensorflow,h5,pytorch]

# For all dependencies
pip install modelaudit[all]

# Or install specific components:
pip install modelaudit[tensorflow,h5,pytorch]  # Core ML frameworks
pip install modelaudit[cloud,mlflow]           # Remote model access
pip install modelaudit[numpy1]                 # NumPy 1.x compatibility
```

### Docker

After verifying the registry image and tag, mount only the artifact directory and make the mount read-only. This example disables container networking, so it cannot fetch remote artifacts or send telemetry:

```bash
mkdir -p models
docker pull ghcr.io/promptfoo/modelaudit:latest
docker run --rm --network=none \
  --mount type=bind,src="$PWD/models",dst=/models,readonly \
  ghcr.io/promptfoo/modelaudit:latest scan /models/model.pkl
```

A container still has its assigned OS privileges and resources. Review the image, bind mounts, and resource limits before scanning an untrusted artifact.

## Usage

### Basic Command Structure

```bash
promptfoo scan-model [OPTIONS] PATH...
```

### Examples

```bash
# Scan a single model file
promptfoo scan-model model.pkl --no-share

# Fetch and scan model files from Hugging Face
promptfoo scan-model https://huggingface.co/bert-base-uncased --no-share
promptfoo scan-model hf://microsoft/resnet-50 --no-share

# Scan from cloud storage
promptfoo scan-model s3://YOUR_VERIFIED_BUCKET/model.pt --no-share
promptfoo scan-model gs://YOUR_VERIFIED_BUCKET/model.h5 --no-share

# Scan from MLflow registry
promptfoo scan-model models:/MyModel/1 --no-share

# Scan multiple models and directories
promptfoo scan-model model.pkl model2.h5 models_directory --no-share

# Export results to JSON
promptfoo scan-model model.pkl --no-share --format json --output results.json

# Export results to SARIF for security tool integration
promptfoo scan-model model.pkl --no-write --format sarif --output results.sarif

# Add custom blacklist patterns
promptfoo scan-model model.pkl --no-share --blacklist "unsafe_model" --blacklist "malicious_net"

# Enable verbose output
promptfoo scan-model model.pkl --no-share --verbose

# Set file size limits
promptfoo scan-model models/ --no-share --max-size 1GB

# Generate Software Bill of Materials
promptfoo scan-model model.pkl --no-share --sbom sbom.json

# Enable strict mode for security-critical scans
promptfoo scan-model model.pkl --no-share --strict

# List scanner IDs and run only selected scanners
promptfoo scan-model --list-scanners
promptfoo scan-model models/ --no-share --scanners pickle,tf_savedmodel

# Preview scan without actually processing
promptfoo scan-model model.pkl --no-share --dry-run
```

See the [Advanced Usage](./usage.md) guide for authentication and remote-source setup. Treat verbose output as sensitive: parse failures can include raw scanner output in diagnostics.

:::info Alternative Installation and Usage

- **Standalone**: `modelaudit scan` invokes the scanner directly. It does not create a Promptfoo audit, apply Promptfoo sharing controls, or normalize output through the wrapper.
- **Web Interface**: For a GUI experience, use `promptfoo view` and navigate to `/model-audit` for visual scanning and configuration.

:::

### Options

| Option              | Description                                                     |
| ------------------- | --------------------------------------------------------------- |
| `--blacklist`, `-b` | Additional blacklist patterns to check against model names      |
| `--format`, `-f`    | Output format (`text` \| `json` \| `sarif`) [default: text]     |
| `--output`, `-o`    | Output file path (prints to stdout if not specified)            |
| `--timeout`, `-t`   | Scan timeout in seconds [default: 300]                          |
| `--verbose`, `-v`   | Enable verbose output                                           |
| `--max-size`        | Maximum total size to scan (e.g., `500MB`, `1GB`)               |
| `--sbom`            | Generate CycloneDX Software Bill of Materials with license info |
| `--strict`          | Fail on warnings; enable stricter validation                    |
| `--dry-run`         | Preview scan without processing files                           |
| `--scanners`        | Only run selected scanners                                      |
| `--exclude-scanner` | Exclude scanners from the default scanner set                   |
| `--list-scanners`   | Print available scanner IDs and class names                     |
| `--quiet`           | Suppress non-critical output                                    |
| `--progress`        | Force-enable progress reporting                                 |
| `--no-cache`        | Disable caching of downloaded files                             |
| `--no-write`        | Delegate directly; skip Promptfoo database storage and sharing  |
| `--no-share`        | Disable sharing while retaining normal local audit storage      |

## Web Interface

Promptfoo includes a web interface for ModelAudit at `/model-audit` with visual path selection, real-time progress tracking, and detailed results visualization.

**Access:** Run `promptfoo view` on a trusted, isolated network and open `http://localhost:15500/model-audit`. The viewer has no built-in authentication and can listen beyond loopback; the URL alone is not an access-control boundary.

**Key Features:**

- Visual file/directory selection with current working directory context
- GUI configuration for all scan options (blacklist patterns, timeouts, file limits)
- Live scanning progress and tabbed results display with severity color coding
- Scan history and automatic installation detection

## Supported Formats

Available scanners and optional dependencies depend on the installed ModelAudit version. Run `promptfoo scan-model --list-scanners` for its catalog; scanner count, scanner IDs, and supported file formats are different quantities.

### Model Formats

| Format                    | Extensions                                           | Description                                             |
| ------------------------- | ---------------------------------------------------- | ------------------------------------------------------- |
| **PyTorch**               | `.pt`, `.pth`, `.bin`                                | PyTorch model files and checkpoints                     |
| **TensorFlow SavedModel** | `.pb`, directories                                   | TensorFlow's standard model format                      |
| **TensorFlow Lite**       | `.tflite`                                            | Mobile-optimized TensorFlow models                      |
| **TensorRT**              | `.engine`, `.plan`                                   | NVIDIA GPU-optimized inference engines                  |
| **Keras**                 | `.h5`, `.keras`, `.hdf5`                             | Keras/TensorFlow models in HDF5 format                  |
| **ONNX**                  | `.onnx`                                              | Open Neural Network Exchange format                     |
| **SafeTensors**           | `.safetensors`                                       | Hugging Face's secure tensor format                     |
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

| Source                   | URL Format                                           | Example                                                            |
| ------------------------ | ---------------------------------------------------- | ------------------------------------------------------------------ |
| **HuggingFace Hub**      | `https://huggingface.co/`, `https://hf.co/`, `hf://` | `hf://microsoft/resnet-50`                                         |
| **Amazon S3**            | `s3://`                                              | `s3://YOUR_VERIFIED_BUCKET/model.pt`                               |
| **Google Cloud Storage** | `gs://`                                              | `gs://YOUR_VERIFIED_BUCKET/model.h5`                               |
| **Cloudflare R2**        | `r2://`                                              | `r2://YOUR_VERIFIED_BUCKET/model.safetensors`                      |
| **MLflow Registry**      | `models:/`                                           | `models:/MyModel/1`                                                |
| **JFrog Artifactory**    | `https://*.jfrog.io/`                                | `https://artifactory.example.invalid/artifactory/models/model.pkl` |
| **DVC**                  | `.dvc` files                                         | `model.pkl.dvc`                                                    |

## Security Checks Performed

The scanner looks for various security issues, including:

- **Malicious Code**: Detecting potentially dangerous code in pickled models
- **Suspicious Operations**: Identifying risky TensorFlow operations and custom ONNX operators
- **Unsafe Layers**: Finding potentially unsafe Keras Lambda layers
- **Blacklisted Names**: Checking for models with names matching suspicious patterns
- **Dangerous Serialization**: Detecting unsafe pickle opcodes, nested pickle payloads, and decode-exec chains
- **Dill/Joblib**: Format and embedded serialization checks
- **Encoded Payloads**: Looking for suspicious strings that might indicate hidden code
- **Risky Configurations**: Identifying dangerous settings in model architectures
- **XML Security**: Detecting XXE attacks and malicious content in PMML files
- **Embedded Executables**: Detecting Windows PE, Linux ELF, and macOS Mach-O files
- **Container Security**: Scanning model files within OCI/Docker container layers
- **Compression Attacks**: Detecting zip bombs and decompression attacks
- **Weight Anomalies**: Statistical patterns for investigation, not proof of a backdoor
- **Format Integrity**: Validating file format structure
- **License Metadata**: License indicators that require legal or owner review
- **DVC Integration**: Automatic resolution and scanning of DVC-tracked models
- **Secrets Detection**: Finding embedded API keys, tokens, and credentials
- **Network Analysis**: Detecting URLs, IPs, and socket usage that could enable data exfiltration
- **JIT Code Detection**: Scanning TorchScript, ONNX custom ops, and other JIT-compiled code

## Interpreting Results

In ModelAudit 0.2.55, a completed scan can report `success: true` even when it finds security issues. Check the findings or the exit code to decide whether to accept a model.

The scan results are classified by severity:

- **CRITICAL**: High-severity findings that need prompt review
- **WARNING**: Potential issues that require review
- **INFO**: Informational findings, not necessarily security concerns
- **DEBUG**: Additional details (only shown with `--verbose`)

Some issues include a "Why" explanation to help understand the security risk:

```
1. suspicious_model.pkl (pos 28): [CRITICAL] Suspicious module reference found: posix.system
   Why: The 'os' module provides direct access to operating system functions.
```

## Integration in Workflows

ModelAudit is particularly useful in CI/CD pipelines when incorporated with Promptfoo:

```bash
# Example CI/CD script segment
npm install -g promptfoo
pip install modelaudit
promptfoo scan-model --no-share --format json --output scan-results.json ./models/
if [ $? -ne 0 ]; then
  echo "Scan did not exit cleanly; inspect findings and operational status in scan-results.json"
  exit 1
fi
```

### Exit Codes

ModelAudit returns specific exit codes for automation:

- **0**: The scan completed without reported findings.
- **1**: Findings were reported, or the wrapper encountered certain startup or termination failures.
- **2 or greater**: The scanner reported an operational or argument error.

:::tip CI/CD Best Practice
Inspect the result and process status to distinguish findings from an incomplete scan. An exit code of 0 does not establish that an artifact is safe.
:::

## Requirements

Install ModelAudit separately; particular formats may require optional dependencies. ModelAudit v0.2.59 requires Python 3.10 through 3.15:

```bash
# For TensorFlow models
pip install tensorflow

# For PyTorch models
pip install torch

# For Keras models with HDF5
pip install h5py

# For YAML configuration scanning
pip install pyyaml

# For SafeTensors support
pip install safetensors

# For HuggingFace URL scanning
pip install huggingface-hub

# For cloud storage scanning
pip install boto3 google-cloud-storage

# For MLflow registry scanning
pip install mlflow
```

### NumPy Compatibility

ModelAudit supports both NumPy 1.x and 2.x. If you encounter NumPy compatibility issues:

```bash
# Force NumPy 1.x if needed for full compatibility
pip install modelaudit[numpy1]
```

## See Also

- [Advanced Usage](./usage.md)
- [Scanner Reference](./scanners.md)
