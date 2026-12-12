---
title: ModelAudit Scanners
description: Choose ModelAudit scanners by ID or file format. Learn how to interpret security findings in model weights, archives, configuration files, and model cards.
keywords:
  [
    modelaudit,
    model security,
    AI security,
    ML security scanning,
    pickle scanner,
    pytorch security,
    tensorflow security,
    keras security,
    onnx security,
    model vulnerability detection,
    malicious code detection,
    backdoor detection,
    model file scanning,
  ]
sidebar_label: Scanners
sidebar_position: 200
---

# ModelAudit Scanners

Start with `promptfoo scan-model models/` to let ModelAudit choose scanners for each file. Use the IDs below to narrow a scan or to look up a finding in your report.

## Selecting Scanners

Run `--list-scanners` to see the full catalog for your installed version. The web UI shows the same list under **Advanced Scan Options**. If a scanner is unavailable, run `modelaudit doctor --show-failed` to check for missing dependencies.

```bash
promptfoo scan-model --list-scanners
promptfoo scan-model models/ --scanners pickle,tf_savedmodel
promptfoo scan-model models/ --exclude-scanner weight_distribution
```

`--scanners` limits the scan to the IDs or class names you specify. `--exclude-scanner` removes scanners from that list or from the default set. Check `scanner_selection` in the JSON report to see which scanners you selected.

For an archive, select scanners for both the container and its contents. This command checks a ZIP archive and the pickles inside it.

```bash
promptfoo scan-model archive.zip --scanners zip,pickle
```

## Pickle Scanner

**ID** `pickle` · **Files** `.pkl`, `.pickle`, `.dill`, `.bin`, `.pt`, `.pth`, `.ckpt`, `.joblib`

Loading a pickle can call Python functions. ModelAudit inspects pickle and dill instructions for references to functions such as `eval`, `exec`, and `os.system`. To investigate a finding, check the module, function, and position in the file.

| Pickle instruction                   | What to review                                                      |
| ------------------------------------ | ------------------------------------------------------------------- |
| `GLOBAL`, `STACK_GLOBAL`             | Which module and name the loader resolves                           |
| `REDUCE`                             | Which callable receives the arguments stored in the pickle          |
| `INST`, `OBJ`, `NEWOBJ`, `NEWOBJ_EX` | Which class the loader instantiates and what its constructor can do |

The scanner also looks for encoded payloads, embedded executables, credentials, network calls, and scripts.

## TensorFlow SavedModel Scanner

**ID** `tf_savedmodel` · **Files** `.pb` and SavedModel directories

The scanner checks the graph for operations that call Python, such as `PyFunc`, or read and write files. Scan the SavedModel directory to include assets and supporting files alongside `saved_model.pb`.

## TensorFlow Lite Scanner

**ID** `tflite` · **Files** `.tflite`

A custom operator relies on code supplied by the runtime. Check that you recognize the operator name and trust its implementation. ModelAudit also flags unusually large tensor dimensions and excessive counts of subgraphs, tensors, or operators.

## TensorRT Scanner

**ID** `tensorrt` · **Files** `.engine`, `.plan`, `.trt`

The scanner looks for TensorRT plugin entry points, references to shared libraries (`.so`, `.dll`), and embedded ELF executables. It also flags paths such as `/tmp/` or `../` and strings associated with script execution. Compare any library names with the plugins you expect the engine to use.

## Keras H5 Scanner

**ID** `keras_h5` · **Files** `.h5`, `.hdf5`, HDF5-based `.keras`

Keras `Lambda` layers can store Python code that runs when the model loads or during inference. ModelAudit checks layer and training configurations for these functions, custom objects, and suspicious module references. It also checks HDF5 links to external files.

## Keras ZIP Scanner

**ID** `keras_zip` · **Files** ZIP-based `.keras` and `.zip`

ModelAudit checks `config.json` for serialized `Lambda` functions, including base64-encoded Python code, and inspects custom objects and compile settings. It also checks archive entries for Python files, executables, and embedded HDF5 weights.

## ONNX Scanner

**ID** `onnx` · **Files** `.onnx`

ONNX models can store tensor data in separate files. ModelAudit checks whether those paths escape the model directory and whether the data sizes match the tensor definitions. It also flags custom operators so you can review the code that implements them.

## OpenVINO Scanner

**ID** `openvino` · **Files** `.xml` with companion `.bin` weights

Scan the OpenVINO IR XML file alongside its weights. ModelAudit checks layer types, attributes, and references to external libraries. It reports malformed XML, missing or oversized weights, links that resolve outside the model directory, and pickle data inside the weights file.

## PyTorch Zip Scanner

**ID** `pytorch_zip` · **Files** ZIP-based `.pt`, `.pth`, `.ckpt`, `.pkl`, `.bin`

A PyTorch checkpoint can store Python objects in `data.pkl` alongside the tensor data. ModelAudit checks the archive structure, inspects embedded pickles, and looks for TorchScript, Python source, scripts, and executables.

## ExecuTorch Scanner

**ID** `executorch` · **Files** `.pte`, `.ptl`, and recognized mobile archives such as `.pt`

ModelAudit validates the binary program format. For ZIP-based archives, it checks entry paths and sizes, scans embedded pickles, and flags Python files and executables.

## GGUF/GGML Scanner

**ID** `gguf` · **Files** `.gguf`, `.ggml`, `.ggmf`, `.ggjt`, `.ggla`, `.ggsa`

ModelAudit checks file headers and looks for unexpected content such as an embedded ZIP archive. For GGUF, it also inspects metadata and chat templates, checks tensor dimensions and block alignment, and verifies that tensor offsets and sizes fit within the file.

## Joblib Scanner

**ID** `joblib` · **Files** `.joblib`

Joblib can compress pickled Python objects. ModelAudit limits the decompressed size and compression ratio, then checks the pickle data for code that could run when you load the model.

## Skops Scanner

**ID** `skops` · **Files** `.skops` and ZIP archives with a skops schema, including those named `.pkl`

ModelAudit looks for patterns associated with these skops vulnerabilities. Check the version of skops in the environment that will load the file.

| Advisory                                                            | What the scanner looks for                              | First patched version |
| ------------------------------------------------------------------- | ------------------------------------------------------- | --------------------- |
| [CVE-2025-54412](https://github.com/advisories/GHSA-m7f4-hrc6-fwg3) | Inconsistent type validation in `OperatorFuncNode`      | 0.12.0                |
| [CVE-2025-54413](https://github.com/advisories/GHSA-4v6w-xpmh-gfgp) | Unsafe attribute access through `MethodNode`            | 0.12.0                |
| [CVE-2025-54886](https://github.com/advisories/GHSA-378x-6p4f-8jgm) | `Card.get_model` falling back to joblib deserialization | 0.13.0                |

## Flax/JAX Scanner

**ID** `flax_msgpack` · **Files** `.msgpack`, `.flax`, `.orbax`, `.jax`

For MessagePack checkpoints, ModelAudit validates the structure and array metadata. It checks for excessive nesting, oversized values, and keys or strings that reference code or JAX transformations.

## JAX Checkpoint Scanner

**ID** `jax_checkpoint` · **Files** `.ckpt`, `.checkpoint`, `.orbax-checkpoint`, JAX `.json` and `.pickle` files, and Orbax directories

ModelAudit examines restore functions in Orbax metadata and looks for callbacks such as `jax.experimental.host_callback.call`. It also checks pickle instructions in serialized checkpoints.

## NumPy Scanner

**ID** `numpy` · **Files** `.npy`, including arrays inside `.npz` archives

The scanner checks the header, data type, shape, and declared size of each array. Object arrays can contain pickled Python objects, so ModelAudit inspects the embedded pickle data. To include all three checks when you scan an `.npz` archive, use `--scanners zip,numpy,pickle`.

## OCI Layer Scanner

**ID** `oci_layer` · **Files** `.manifest` with `.tar.gz` layer references

ModelAudit reads JSON or YAML manifests, checks the paths of files in each referenced layer, and passes supported model files to their format scanners. Check the report for entries that exceeded extraction limits.

## Manifest Scanner

**ID** `manifest` · **Files** `.cfg`, `.config`, `.ini`, `.json`, `.manifest`, `.metadata`, `.model`, `.toml`, `.xml`, `.yaml`, `.yml`

The scanner checks model names against your blacklist and looks for remote downloads, network calls, credentials in URLs, and weak checksums such as MD5 and SHA-1. It also checks embedded Jinja templates.

## Text Scanner

**ID** `text` · **Files** `.txt`, `.md`, `.markdown`, `.rst`, `.env`

ModelAudit uses the file's role when interpreting a match. For example, a URL in a vocabulary list has a different meaning from a command in a README that downloads and runs a script. The scanner also looks for exposed credentials.

## Jinja2 Template Scanner

**ID** `jinja2_template` · **Files** `.gguf`, `.json`, `.yaml`, `.yml`, `.jinja`, `.j2`, `.template`

A tokenizer or GGUF file can supply the template that formats a chat prompt. ModelAudit checks expressions for attempts to access Python objects, import modules, or run code during rendering. These checks include patterns associated with CVE-2024-34359 in `llama-cpp-python`.

## Metadata Scanner

**ID** `metadata` · **Files** READMEs, model cards such as `MODEL_CARD.md`, and `model-index.yml` or `model-index.yaml`

The scanner checks documentation and examples for exposed secrets, including credentials embedded in download URLs.

## PyTorch Binary Scanner

**ID** `pytorch_binary` · **Files** raw PyTorch `.bin` files

Alongside basic tensor structure checks, ModelAudit looks for code, script headers, and patterns you added to the blacklist. It checks executable signatures for Windows PE, Linux ELF, and macOS Mach-O files.

## ZIP Archive Scanner

**ID** `zip` · **Files** `.zip`, `.npz`, `.mar`

ModelAudit checks for absolute paths and entries that use `..` to escape the extraction directory. It scans supported files inside nested archives and limits nesting depth, entry count, file sizes, and compression ratios.

By default, ModelAudit 0.3.0 skips extraction if an entry would expand to at least 1 MiB and more than 100 times its compressed size. Look for a `Compression Ratio Check` warning (`S410`) when reviewing coverage.

## TAR Scanner

**ID** `tar` · **Files** `.tar`, `.tar.gz`, `.tgz`, `.tar.bz2`, `.tbz2`, `.tar.xz`, `.txz`

TAR entries can link to files outside the archive. ModelAudit checks paths and link targets, limits the number and size of entries, and scans supported files and nested archives.

## 7-Zip Scanner

**ID** `sevenzip` · **Files** `.7z`

ModelAudit checks entry paths and limits extraction to guard against highly compressed or deeply nested archives. If encryption prevents inspection, scan a decrypted copy before relying on the results.

## Weight Distribution Scanner

**ID** `weight_distribution` · **Files** `.pt`, `.pth`, `.h5`, `.keras`, `.hdf5`, `.pb`, and SavedModel directories

The scanner looks for neurons with unusually large weights or weight vectors that differ from others in the same layer. Training can also produce outliers. Compare flagged weights with a trusted checkpoint before drawing conclusions about a possible backdoor.

ModelAudit 0.3.0 uses the following settings by default.

| Setting                       | Default | What it controls                                                                               |
| ----------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `z_score_threshold`           | `3.0`   | How far a neuron's weight magnitude must deviate from the layer average to count as an outlier |
| `cosine_similarity_threshold` | `0.7`   | How similar a weight vector must be to its closest peer                                        |
| `weight_magnitude_threshold`  | `3.0`   | Standard deviation threshold for individual weights                                            |
| `llm_vocab_threshold`         | `10000` | Output count used to identify large vocabulary layers                                          |
| `enable_llm_checks`           | `false` | Whether to apply stricter checks to likely language models                                     |

Large vocabulary layers naturally vary in weight magnitude. By default, ModelAudit uses a higher threshold for models it identifies as LLMs.

## SafeTensors Scanner

**ID** `safetensors` · **Files** `.safetensors` and `.bin` with a SafeTensors header

ModelAudit validates the JSON header and checks metadata for encoded payloads. It compares each tensor's shape and data type with its byte range, then checks for gaps, overlaps, and offsets outside the file.

## PaddlePaddle Scanner

**ID** `paddle` · **Files** `.pdmodel`, `.pdiparams`

Scan the model definition and its parameter file together. ModelAudit checks for embedded code and suspicious strings and records whether it found the companion file.

## XGBoost Scanner

**ID** `xgboost` · **Files** `.bst`, `.model`, `.json`, `.ubj`

ModelAudit checks binary, JSON, and UBJSON model structures. It looks for malformed trees, unusually large parameter values, code in configuration strings, and pickle data disguised as a native binary model.

## PMML Scanner

**ID** `pmml` · **Files** `.pmml`

ModelAudit checks Predictive Model Markup Language files for XML declarations such as `<!DOCTYPE>` and `<!ENTITY>` that can enable external entity attacks. It checks for a `<PMML>` root and a version attribute, then looks for scripts, commands, and external references in attributes and element text, including `<Extension>` content.

If `defusedxml` is unavailable, ModelAudit skips XML parsing and reports a failed `XML Parser Security Check`. Restore the dependency and repeat the scan.

## Auto Format Detection

A `.bin` file might contain raw tensors, a pickle, a PyTorch ZIP archive, ONNX, or SafeTensors data. ModelAudit uses header bytes and internal structure to distinguish these formats. For example, a file named `weights.bin` with a SafeTensors header can trigger the SafeTensors scanner. If ModelAudit recognizes no other format, it checks the file as raw PyTorch weights.

## License Checking and Compliance

ModelAudit looks for license declarations in file headers, metadata, and license files. It flags terms that may affect deployment, such as AGPL obligations for network services or Creative Commons restrictions on commercial use. It can also flag datasets with no license declaration.

Use `--sbom` to write a CycloneDX software bill of materials with component details, risk scores, and available license and copyright information.

```bash
promptfoo scan-model ./models/ --sbom model-sbom.json
```

Check the license text for each flagged component against your intended use.

## Network Communication Detection

ModelAudit looks for URLs, IP addresses, ports, network libraries, calls such as `socket.connect` and `requests.get`, and configuration keys such as `callback_url`. A URL alone doesn't tell you whether the model contacts that host. Check where it appears and which code uses it.

## Secrets Detection

ModelAudit looks for API keys, authentication tokens, passwords, private keys, database connection strings, and webhook URLs. Treat reports as sensitive because they can contain the original credential. If you confirm a leak, revoke or rotate the credential and remove it from the artifact.

## JIT/Script Detection

ModelAudit looks for code that runs at inference time, including TorchScript, TensorFlow functions, and custom ONNX operators. It also checks for dynamic compilation and execution through `compile()`, `eval()`, or `exec()`. Review what the flagged code can access in the deployment environment.

## HuggingFace URL Support

Pass a Hugging Face repository URL directly to `promptfoo scan-model`. ModelAudit uses `huggingface-hub` to retrieve files for the scan. It accepts `https://huggingface.co/user/model`, `https://hf.co/user/model`, and `hf://user/model`.

For private repositories, see [Hugging Face authentication](./usage.md#huggingface).
