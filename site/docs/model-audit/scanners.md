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

ModelAudit selects scanners based on the format and contents of each file. Start with `promptfoo scan-model models/` to scan a directory with the default set. Use the IDs below to narrow a scan or to look up a finding in your report.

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

**Scanner ID** `pickle` · **File types** `.pkl`, `.pickle`, `.dill`, `.bin`, `.pt`, `.pth`, `.ckpt`, `.joblib`

Python pickle files can call functions when an application loads them. ModelAudit inspects the instructions in standard pickle and dill files without unpickling the model.

**Key checks**

- References to modules such as `os`, `subprocess`, and `sys`
- Calls to functions such as `eval`, `exec`, and `os.system`
- Instructions that import objects, invoke functions, or construct instances
- Encoded payloads, suspicious strings, and embedded executables
- Network calls, URLs, IP addresses, and embedded credentials
- Script execution and just-in-time (JIT) compilation patterns

**Reading a pickle finding**

Check the module, function, and position in the file. ML libraries often use the same instructions to reconstruct tensors. Review the specific callable and its arguments before deciding whether the file is safe to load.

| Pickle instruction                   | What to review                                                      |
| ------------------------------------ | ------------------------------------------------------------------- |
| `GLOBAL`, `STACK_GLOBAL`             | Which module and name the loader resolves                           |
| `REDUCE`                             | Which callable receives the arguments stored in the pickle          |
| `INST`, `OBJ`, `NEWOBJ`, `NEWOBJ_EX` | Which class the loader instantiates and what its constructor can do |

## TensorFlow SavedModel Scanner

**Scanner ID** `tf_savedmodel` · **File types** `.pb` and SavedModel directories

A TensorFlow SavedModel stores a graph in `saved_model.pb`. The graph can call Python functions or access files when it runs.

**Key checks**

- TensorFlow operations that read or write files
- Python callbacks such as `PyFunc`, `PyCall`, and `EagerPyFunc`
- Function references and embedded code that invoke system commands
- Keras `Lambda` layers in the graph or in `keras_metadata.pb`
- Python files and suspicious content in the model directory and its assets

Scan the entire SavedModel directory to include supporting files. If you scan only `saved_model.pb`, the report won't cover the rest of the directory.

```bash
promptfoo scan-model saved_model/
```

## TensorFlow Lite Scanner

**Scanner ID** `tflite` · **File types** `.tflite`

TensorFlow Lite models use a compact FlatBuffer format for mobile and embedded devices. A custom operator relies on code supplied by the runtime.

**Key checks**

- Custom operators, including Flex operations that use the TensorFlow runtime
- Malformed FlatBuffer structures and operator references
- Excessive numbers of subgraphs, tensors, or operators
- Tensor dimensions large enough to risk integer overflow

Check the reported operator name against the implementation in your app. If the report says the `tflite` package is missing, install `modelaudit[tflite]` and repeat the scan.

## TensorRT Scanner

**Scanner ID** `tensorrt` · **File types** `.engine`, `.plan`, `.trt`

NVIDIA TensorRT engine files can reference custom plugins and shared libraries. Compare the names in the report with the plugins your inference service loads.

**Key checks**

- Paths such as `/tmp/` and `../` that point to temporary or parent directories
- Shared library references (`.so` and `.dll`) and calls to `LoadLibrary`
- TensorRT plugin entry points such as `getPluginCreators`
- Embedded Linux ELF executables and shared objects
- Strings associated with script execution, such as `exec`, `eval`, and `import`

## Keras H5 Scanner

**Scanner ID** `keras_h5` · **File types** `.h5`, `.hdf5`, HDF5-based `.keras`

Keras models stored in HDF5 can include a training configuration as well as weights. A `Lambda` layer can store Python code that runs when the model loads or during inference.

**Key checks**

- `Lambda` layers and serialized Python functions
- Suspicious module references in nested or wrapped layers
- Custom layers and objects in model and training configurations
- Strings associated with code execution in layer settings
- HDF5 links and weight references to external files

If a `.keras` file contains a ZIP archive, see the [Keras ZIP scanner](#keras-zip-scanner). For HDF5 support, install `modelaudit[h5]`.

## Keras ZIP Scanner

**Scanner ID** `keras_zip` · **File types** ZIP-based `.keras` and `.zip`

The ZIP-based Keras format stores the model configuration in `config.json` alongside metadata and weights. ModelAudit checks the configuration and archive members separately.

**Key checks**

- Missing or malformed `config.json`
- `Lambda` layers with base64-encoded Python code
- Custom objects, wrapped layers, and module references in the model and compile settings
- Python source, compiled Python files, or executables bundled with the model
- HDF5 weights stored inside the archive

Missing `h5py` support can leave the weights unchecked even if the scanner successfully parsed the configuration. Install `modelaudit[h5]` before rescanning.

## ONNX Scanner

**Scanner ID** `onnx` · **File types** `.onnx`

An Open Neural Network Exchange (ONNX) model can store tensor data in separate files and delegate operations to custom code.

**Key checks**

- Custom operator domains and operators that call Python
- External data paths that escape the model directory, including through symbolic links
- Missing or invalid locations for external tensor data
- Tensor dimensions and sizes that disagree with the available data
- Invalid protobuf structures and fields outside the installed ONNX schema

Keep the original directory layout when you copy a model for scanning. If an external data check fails, compare the path, byte offset, and length in the model with the referenced file.

## OpenVINO Scanner

**Scanner ID** `openvino` · **File types** `.xml` with companion `.bin` weights

An Intel OpenVINO Intermediate Representation (IR) model usually pairs an XML file describing the layers with a binary file containing the weights.

**Key checks**

- Malformed XML and suspicious layer types or attributes
- References to external libraries in layer definitions
- Missing or oversized `.bin` weights
- Symbolic links that resolve outside the model directory
- Pickle data in the companion weights file

For example, keep `model.xml` and `model.bin` together and scan `model.xml` so ModelAudit can find the weights.

## PyTorch Zip Scanner

**Scanner ID** `pytorch_zip` · **File types** ZIP-based `.pt`, `.pth`, `.ckpt`, `.pkl`, `.bin`

A PyTorch ZIP checkpoint can store Python objects in `data.pkl` alongside tensor data. The scanner inspects these objects and the other files packaged with them.

**Key checks**

- Suspicious function references and serialization instructions in embedded pickles
- Python source files, executable scripts, and binaries
- TorchScript and other JIT execution patterns
- Inconsistent archive structure and unexpected nested ZIP files
- Known PyTorch vulnerabilities when the relevant version information is available

A `.pt` or `.pth` file can also be a standalone pickle. To restrict a scan to PyTorch archives and Python pickles, include both scanners.

```bash
promptfoo scan-model checkpoint.pt --scanners pytorch_zip,pickle
```

## ExecuTorch Scanner

**Scanner ID** `executorch` · **File types** `.pte`, `.ptl`, and recognized mobile archives such as `.pt`

ExecuTorch packages models for mobile and edge devices. ModelAudit validates the binary program format and inspects the members of ZIP-based mobile archives.

**Key checks**

- Binary program signatures and archive structure
- Embedded pickles and suspicious serialization instructions
- Python code or executables bundled in the archive
- Paths that lead outside the archive
- Entry counts, compression ratios, and total uncompressed size

## GGUF/GGML Scanner

**Scanner ID** `gguf` · **File types** `.gguf`, `.ggml`, `.ggmf`, `.ggjt`, `.ggla`, `.ggsa`

GGUF and GGML files store model tensors in a binary format often used for quantized language models. The scanner checks the header and file size and looks for unexpected content such as an embedded ZIP archive.

**Key checks**

- Truncated headers and unexpected GGML version values
- Duplicate GGUF metadata keys, suspicious values, and embedded chat templates
- Invalid tensor dimensions, unknown types, and incorrect alignment for quantized blocks
- Tensor offsets and sizes that extend beyond the file or conflict with other tensors
- Excessive metadata and tensor counts that could exhaust memory during parsing

For a GGUF chat template finding, review the template that your inference runtime will render. See the [Jinja2 template checks](#jinja2-template-scanner).

## Joblib Scanner

**Scanner ID** `joblib` · **File types** `.joblib`

Libraries such as scikit-learn use joblib to save models. Joblib can compress pickled Python objects, so the scanner checks both the compression and the code that could run during loading.

**Key checks**

- Format detection for direct pickles, compressed pickle streams, and ZIP archives
- Suspicious compression ratios that could indicate a decompression bomb
- Limits on the total number of decompressed bytes
- Function calls and embedded pickle data, including wrappers for NumPy arrays

The default maximum decompression ratio in ModelAudit 0.3.0 is 100 to 1. A legitimate model can exceed that limit. If decompression stops, the scanner cannot inspect the entire payload.

## Skops Scanner

**Scanner ID** `skops` · **File types** `.skops` and ZIP archives with a skops schema, including those named `.pkl`

The skops library saves scikit-learn estimators in a ZIP archive. ModelAudit inspects the schema and loader references to identify operations that could run when the estimator is restored.

**Key checks**

- Archive structure, compression ratios, and total uncompressed size
- Protocol or version information recorded in the archive
- Structured references to potentially unsafe loader types
- References to `pickle.load` or `joblib.load`, including fallback behavior in model cards

Check the version of skops in the environment that will load the file. The archive can contain patterns associated with the following vulnerabilities.

| Advisory                                                            | What the scanner looks for                              | First patched version |
| ------------------------------------------------------------------- | ------------------------------------------------------- | --------------------- |
| [CVE-2025-54412](https://github.com/advisories/GHSA-m7f4-hrc6-fwg3) | Inconsistent type validation in `OperatorFuncNode`      | 0.12.0                |
| [CVE-2025-54413](https://github.com/advisories/GHSA-4v6w-xpmh-gfgp) | Unsafe attribute access through `MethodNode`            | 0.12.0                |
| [CVE-2025-54886](https://github.com/advisories/GHSA-378x-6p4f-8jgm) | `Card.get_model` falling back to joblib deserialization | 0.13.0                |

## Flax/JAX Scanner

**Scanner ID** `flax_msgpack` · **File types** `.msgpack`, `.flax`, `.orbax`, `.jax`

Flax and JAX can store checkpoints in MessagePack format. The scanner checks serialized objects and the metadata used to reconstruct arrays.

**Key checks**

- Malformed MessagePack structures and unexpected data types
- Oversized values and deeply nested objects that could exhaust memory
- Invalid array shapes in JAX metadata
- Keys and strings that reference executable code or JAX transformations

## JAX Checkpoint Scanner

**Scanner ID** `jax_checkpoint` · **File types** `.ckpt`, `.checkpoint`, `.orbax-checkpoint`, JAX `.json` and `.pickle` files, and Orbax directories

JAX checkpoints can contain several kinds of serialized data. For Orbax checkpoints, the directory structure and restore metadata help determine how the loader reconstructs the model.

**Key checks**

- JAX callbacks such as `jax.experimental.host_callback.call`, `jax.experimental.io_callback`, and `jax.debug.callback`
- Custom `restore_fn` values in Orbax metadata
- Suspicious instructions in pickle-based checkpoints
- Directory structure, file sizes, and limits on how much metadata the scanner can inspect

For an Orbax checkpoint, pass the checkpoint directory so the scanner can inspect its metadata alongside the data files.

## NumPy Scanner

**Scanner ID** `numpy` · **File types** `.npy`, including arrays inside `.npz` archives

NumPy stores a single array in an `.npy` file. An `.npz` file bundles arrays in a ZIP archive. Object arrays can contain pickled Python objects that execute code when loaded.

**Key checks**

- NumPy magic bytes and file headers
- Data types, including object arrays that require pickle
- Array dimensions and declared sizes that exceed configured limits
- File size mismatches that indicate missing or unexpected data
- Embedded pickle instructions in object arrays

If you choose scanners manually for an `.npz` file, include the ZIP, NumPy, and pickle scanners.

```bash
promptfoo scan-model arrays.npz --scanners zip,numpy,pickle
```

## OCI Layer Scanner

**Scanner ID** `oci_layer` · **File types** `.manifest` with `.tar.gz` layer references

Model files can be packaged inside Open Container Initiative (OCI) or Docker image layers. The scanner reads JSON or YAML manifests and looks for the referenced layers on disk.

**Key checks**

- Missing layer files and references outside the manifest directory
- Invalid TAR structures and compressed layers that exceed size limits
- Directory traversal, unsafe link targets, and duplicate paths inside layers
- Model files in each layer, which ModelAudit passes to the appropriate format scanner

A manifest alone may not include the layer data. If you see `Remote Layer Resolution Check`, make the referenced layer available locally and repeat the scan.

## Manifest Scanner

**Scanner ID** `manifest` · **File types** `.cfg`, `.config`, `.ini`, `.json`, `.manifest`, `.metadata`, `.model`, `.toml`, `.xml`, `.yaml`, `.yml`

Model manifests and configuration files can specify where to fetch weights, which model to load, and how to process inputs.

**Key checks**

- Model names and terms that match your `--blacklist` patterns
- Remote artifact locations and network calls in configuration values
- URLs that include credentials
- Weak checksums such as MD5 and SHA-1 used to verify model files
- Embedded Jinja templates that run when the application formats a prompt

For a remote reference, check the destination and the configuration key that selected it. Verify that the destination belongs to a source you trust.

## Text Scanner

**Scanner ID** `text` · **File types** `.txt`, `.md`, `.markdown`, `.rst`, `.env`

The text scanner identifies vocabulary lists, classification labels, model documentation, license files, and other text that accompanies a model.

**Key checks**

- Unusually large text files, with a warning above 100 MiB
- File roles based on names such as `vocab.txt`, `labels.txt`, and `README.md`
- Embedded credentials and network activity in commands and code examples
- Incomplete coverage when a file exceeds a content inspection limit

A URL in a token vocabulary has a different meaning from a command in a README that downloads and runs a script. Check the surrounding text before acting on a match.

## Jinja2 Template Scanner

**Scanner ID** `jinja2_template` · **File types** `.gguf`, `.json`, `.yaml`, `.yml`, `.jinja`, `.j2`, `.template`

Tokenizers and GGUF models can supply Jinja2 templates that format chat prompts. An unsafe template can execute code when the application renders a message.

**Key checks**

- Server-side template injection (SSTI) patterns in standalone and embedded templates
- Attempts to access Python objects, attributes, or globals outside the intended template context
- Expressions that import modules or invoke functions such as `eval` and `exec`
- Patterns associated with CVE-2024-34359 in `llama-cpp-python` chat templates

If the report shows a `Template Size Limit` or `Template Sandbox Safety Probe` failure, check which template the scanner could not fully analyze.

## Metadata Scanner

**Scanner ID** `metadata` · **File types** READMEs, model cards such as `MODEL_CARD.md`, and `model-index.yml` or `model-index.yaml`

A model card often includes authentication examples, download links, and setup commands. These can expose working credentials even when the weights contain no secrets.

**Key checks**

- GitHub access tokens, OpenAI API keys, AWS access key IDs, and Slack tokens
- Bearer tokens and explicit API key assignments in documentation examples
- Credential material in download URLs

Check both the published model card and the instructions it links to before you run setup commands. See [Secrets Detection](#secrets-detection) for steps to take if you find a live credential.

## PyTorch Binary Scanner

**Scanner ID** `pytorch_binary` · **File types** raw PyTorch `.bin` files

A `.bin` file may contain raw PyTorch tensor data. ModelAudit checks the binary content for other files or code embedded alongside the weights.

**Key checks**

- Suspicious imports, function calls, and `eval` or `exec` patterns
- Windows PE, Linux ELF, and macOS Mach-O executable signatures
- Shell script headers with an interpreter path
- Patterns supplied with `--blacklist`
- Unusually small files and invalid tensor structures

The scanner checks the surrounding header bytes before reporting an embedded executable. For example, it validates the DOS header and PE structure when it finds a potential Windows executable.

## ZIP Archive Scanner

**Scanner ID** `zip` · **File types** `.zip`, `.npz`, `.mar`

ZIP archives can contain other archives, pickled objects, scripts, and binary models. ModelAudit inspects entry metadata before passing supported members to their format scanners.

**Key checks**

- Absolute paths or entries that use `..` to escape the extraction directory
- Compression ratios that suggest a ZIP bomb
- Nested archives that exceed the configured depth
- Limits on entry count, individual file sizes, and total uncompressed size
- Embedded model files, including pickles and NumPy arrays

By default, ModelAudit 0.3.0 skips extraction if an entry would expand to at least 1 MiB and more than 100 times its compressed size. Look for a `Compression Ratio Check` warning (`S410`) when reviewing coverage.

## TAR Scanner

**Scanner ID** `tar` · **File types** `.tar`, `.tar.gz`, `.tgz`, `.tar.bz2`, `.tbz2`, `.tar.xz`, `.txz`

TAR archives are common in Linux distributions and container images. An entry can point outside the extraction directory through its path or a link target.

**Key checks**

- Absolute paths and directory traversal using `..`
- Symbolic links and hard links that point outside the archive
- Excessive numbers of entries or unusually large decompressed files
- Supported model files and nested archives inside the TAR file

If a link triggers a finding, inspect the target as well as the entry name. A path that looks local can resolve outside the archive through another link.

## 7-Zip Scanner

**Scanner ID** `sevenzip` · **File types** `.7z`

7-Zip supports nested archives and encryption. ModelAudit limits extraction to avoid exhausting disk space or memory while inspecting the contents.

**Key checks**

- Directory traversal, duplicate entries, and symbolic links
- Excessive nesting depth or entry counts across archives
- Individual and cumulative extraction size limits
- Executable content and supported model files inside the archive

Install `modelaudit[sevenzip]` if the scanner reports a missing `py7zr` dependency. If encryption prevents inspection, scan a decrypted copy before relying on the results.

## Weight Distribution Scanner

**Scanner ID** `weight_distribution` · **File types** `.pt`, `.pth`, `.h5`, `.keras`, `.hdf5`, `.pb`, and SavedModel directories

The weight distribution scanner looks for statistical anomalies that can point to a backdoor or a training irregularity. Compare flagged weights with a trusted checkpoint from the same model family.

**Key checks**

- **Outlier neurons.** The scanner compares the magnitude of each output neuron's weights with others in the same layer using Z-scores and robust statistics.
- **Dissimilar weight vectors.** For layers with 3 to 1,000 outputs, the scanner uses cosine similarity to identify neurons whose weights differ from those of their closest peers.
- **Extreme values.** The scanner also checks individual weights for unusually large magnitudes.

**Configuration options**

ModelAudit 0.3.0 uses the following defaults.

| Setting                       | Default | What it controls                                                                               |
| ----------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `z_score_threshold`           | `3.0`   | How far a neuron's weight magnitude must deviate from the layer average to count as an outlier |
| `cosine_similarity_threshold` | `0.7`   | How similar a weight vector must be to its closest peer                                        |
| `weight_magnitude_threshold`  | `3.0`   | Standard deviation threshold for individual weights                                            |
| `llm_vocab_threshold`         | `10000` | Output count used to identify large vocabulary layers                                          |
| `enable_llm_checks`           | `false` | Whether to apply stricter checks to likely language models                                     |

**Special handling for LLMs**

Large vocabulary layers naturally vary in weight magnitude. By default, ModelAudit uses a higher Z-score threshold for likely language models. With `enable_llm_checks` set to `false`, the scanner still checks for outliers.

Weight analysis depends on the format. PyTorch files require `torch`, HDF5 weights require `h5py`, and reading checkpoint variables from a SavedModel directory requires TensorFlow.

## SafeTensors Scanner

**Scanner ID** `safetensors` · **File types** `.safetensors` and `.bin` with a SafeTensors header

A SafeTensors file starts with the length of its JSON header. The header gives the shape, data type, and byte range of each tensor.

**Key checks**

- Missing or invalid header fields and duplicate keys
- Suspicious metadata, encoded payloads, and oversized sections
- Tensor shapes and data types inconsistent with their byte ranges
- Offsets outside the file or gaps and overlaps between tensors

If an offset check fails, compare the file size and hash with the published artifact. A partial download can also leave tensor data missing.

## PaddlePaddle Scanner

**Scanner ID** `paddle` · **File types** `.pdmodel`, `.pdiparams`

PaddlePaddle stores the model definition in `.pdmodel` and parameters in `.pdiparams`. Scan both files together.

**Key checks**

- Presence of the matching definition or parameter file
- Binary patterns associated with embedded code
- Suspicious strings such as imports and calls to system functions
- Incomplete coverage when a pattern spans the scanner's read boundary

ModelAudit skips some text patterns in `.pdiparams` files because raw tensor bytes can resemble escaped strings or Python method names.

## XGBoost Scanner

**Scanner ID** `xgboost` · **File types** `.bst`, `.model`, `.json`, `.ubj`

XGBoost can save models in binary, JSON, or UBJSON formats. The scanner checks that the contents match the declared format before it inspects the model structure.

**Key checks**

- Missing learner information and malformed model or version fields
- Excessive tree counts, tree depth, or unusually large numeric parameters
- Suspicious code or commands in JSON configuration strings
- Invalid binary structures and pickle content disguised as a native binary model

For an XGBoost estimator saved with `pickle` or `joblib`, use the [Pickle](#pickle-scanner) or [Joblib](#joblib-scanner) checks. If UBJSON decoding is unavailable, install `modelaudit[xgboost]`.

## PMML Scanner

**Scanner ID** `pmml` · **File types** `.pmml`

Predictive Model Markup Language (PMML) files describe models in XML. Entity declarations can make an unsafe parser read external resources, and `<Extension>` elements can carry scripts or references to other files.

**Key checks**

- XML External Entity (XXE) attack patterns, including `<!DOCTYPE`, `<!ENTITY`, `<!ELEMENT`, and `<!ATTLIST` declarations
- Malformed XML, invalid UTF-8, a missing `<PMML>` root, or a missing version attribute
- Script elements, imports, system commands, and calls such as `eval()` and `exec()`
- HTTP, HTTPS, FTP, and local file references in attributes or element text
- Suspicious content in `<Extension>` elements and limits on how much nested content the scanner can inspect

**XML parsing**

ModelAudit uses `defusedxml` for XML parsing. If the package is unavailable, ModelAudit skips parsing and reports a failed `XML Parser Security Check`. Restore the dependency and repeat the scan.

## Auto Format Detection

ModelAudit uses header bytes and internal structure to distinguish files with the same extension. For example, `weights.bin` can contain any of the following formats.

| Format              | What ModelAudit checks                                                                 |
| ------------------- | -------------------------------------------------------------------------------------- |
| Pickle              | Protocol markers such as `\x80\x02` or `\x80\x03` and recognizable pickle instructions |
| SafeTensors         | A length-prefixed JSON header describing tensors and metadata                          |
| ONNX                | Protobuf fields that identify an ONNX model                                            |
| PyTorch ZIP         | A ZIP signature and PyTorch archive entries such as `data.pkl`                         |
| Raw PyTorch tensors | The fallback for `.bin` files when no other format is recognized                       |

This is why a file named `weights.bin` can appear under the SafeTensors scanner in a report. If you select scanners manually, check that your selection covers the contents of the file.

## License Checking and Compliance

ModelAudit looks for license declarations in file headers, license files, and model metadata. The weights, code, and datasets in a single repository can have different license terms.

**Key checks**

- AGPL components that may require source disclosure for network services
- Noncommercial licenses such as Creative Commons Attribution-NonCommercial
- Dataset files without a license declaration or a nearby license file
- SPDX license identifiers and expressions that need review

**Example warnings**

```text
AGPL-licensed components detected (2 files). Review network use restrictions for SaaS deployment.
Non-commercial licensed components detected (2 files). These cannot be used commercially.
```

Check the license text for each flagged component against your intended use. A missing license declaration leaves the terms unresolved.

**Generate a software bill of materials**

Use `--sbom` to write a CycloneDX inventory alongside your scan.

```bash
promptfoo scan-model ./models/ --sbom model-sbom.json
```

The SBOM can include component names, file hashes, risk scores, and available license and copyright information. Compare the hashes with the files you plan to deploy.

## Network Communication Detection

ModelAudit looks for network references in model data, configuration files, and embedded code. A URL alone doesn't tell you whether the model contacts that host.

**Detection patterns**

- HTTP, HTTPS, FTP, SSH, and WebSocket URLs
- IPv4 and IPv6 addresses, domain names, and port numbers
- Imports of network libraries such as `socket`, `urllib`, and `requests`
- Calls such as `urlopen`, `socket.connect`, and `requests.get`
- Keys such as `beacon_url`, `callback_url`, and `exfil_endpoint`

**Reviewing a finding**

Check where the address appears and which code uses it. A README might link to a training dataset. A loader that calls the same address could download additional files or send data from the deployment environment. Check the request and its destination before running that code.

## Secrets Detection

Credentials can appear in model weights, configuration files, or setup examples copied into a model card.

**Detection patterns**

- Cloud access keys and API keys for services such as AWS, Google Cloud, and OpenAI
- JSON Web Tokens, OAuth tokens, GitHub tokens, and bearer tokens
- Hardcoded passwords and authentication strings
- Private keys, including RSA and OpenSSH keys
- Database connection strings with embedded credentials
- Webhook URLs, including Slack webhooks

**Handling exposed credentials**

Treat scan results as sensitive. JSON, SARIF, SBOM, and shared reports can contain the original credential. If you confirm a leak, revoke or rotate the credential, remove it from the artifact, and review who could access the file and its reports.

## JIT/Script Detection

Some model formats include code that the runtime compiles or executes as part of inference. ModelAudit looks for just-in-time (JIT) compilation and scripting patterns in supported model files.

**Key checks**

- TorchScript code packaged with PyTorch models
- Custom ONNX operators that depend on code outside the model
- TensorFlow functions and operations that call Python
- Dynamic compilation and execution through `compile()`, `eval()`, and `exec()`
- Embedded script fragments and shell commands

Review what the flagged code can access in your deployment environment. For a custom operator, identify the library that implements it and verify its source before loading the model.

## HuggingFace URL Support

Pass a Hugging Face repository URL directly to `promptfoo scan-model`. ModelAudit uses `huggingface-hub` to retrieve model files and selects scanners for the weights, configuration, and other supported files.

**Supported URL formats**

- `https://huggingface.co/user/model`
- `https://hf.co/user/model`
- `hf://user/model`

```bash
promptfoo scan-model hf://user/model
```

When you specify scanners, ModelAudit can use their file extensions to narrow the set of remote files it downloads. If you suspect a file has a misleading extension, scan its direct URL so ModelAudit can inspect the contents.

For private repositories, see [Hugging Face authentication](./usage.md#huggingface).
