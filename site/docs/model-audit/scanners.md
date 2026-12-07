---
description: Review ModelAudit checks for model formats and archives, understand the limits of static findings, and select scanners supported by your installed release.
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

ModelAudit selects checks based on the file format it detects. A scanner can flag a structure, pattern, or anomaly for investigation; it cannot establish that a file is malicious or safe to load. The scanners and checks available depend on the installed ModelAudit version.

## Selecting Scanners

Use `--list-scanners` to see the scanner IDs supported by your installed ModelAudit version. Then pass IDs or class names to `--scanners` to run only those scanners, or use `--exclude-scanner` to remove scanners from the default set.

```bash
promptfoo scan-model --list-scanners
promptfoo scan-model models/ --scanners pickle,tf_savedmodel
promptfoo scan-model models/ --exclude-scanner weight_distribution
```

The web UI exposes the same catalog in Advanced Scan Options.

## Pickle Scanner

**File types:** `.pkl`, `.pickle`, `.dill`, `.bin` (when containing pickle data), `.pt`, `.pth`, `.ckpt`

The Pickle Scanner analyzes Python pickle files for security risks, which are common in many ML frameworks. It supports standard pickle files as well as dill-serialized files (an extended pickle format).

**Key checks:**

- Suspicious module imports (e.g., `os`, `subprocess`, `sys`)
- Dangerous functions (e.g., `eval`, `exec`, `system`)
- Pickle opcodes that can participate in object construction or code execution (`REDUCE`, `INST`, `OBJ`, `NEWOBJ`, `STACK_GLOBAL`)
- Encoded payloads and suspicious string patterns
- Embedded executables in binary content
- ML context detection to reduce false positives
- Network communication patterns (URLs, IPs, sockets)
- Embedded credentials (API keys, tokens, passwords)
- JIT/Script execution patterns

**Why it matters:**
Pickle files are a common serialization format for ML models but can execute arbitrary code during unpickling. Attackers can craft malicious pickle files that execute harmful commands when loaded.

## TensorFlow SavedModel Scanner

**File types:** `.pb` files and SavedModel directories

This scanner examines TensorFlow models saved in the SavedModel format.

**Key checks:**

- Suspicious TensorFlow operations that could access files or the system
- Python function calls embedded in the graph
- Operations that allow arbitrary code execution (e.g., `PyFunc`)
- File I/O operations that might access unexpected locations
- Execution operations that could run system commands

**Why it matters:**
TensorFlow models can contain operations that interact with the filesystem or execute arbitrary code, which could be exploited if a malicious model is loaded.

## TensorFlow Lite Scanner

**File types:** `.tflite`

This scanner examines TensorFlow Lite model files, which are optimized for mobile and embedded devices.

**Key checks:**

- Custom operations that could contain malicious code
- Flex delegate operations that enable full TensorFlow ops execution
- Model metadata that could contain executable content
- Suspicious operator configurations or patterns
- Buffer validation to detect tampering

**Why it matters:**
Custom operations and Flex delegate support can expand what a TensorFlow Lite runtime executes. Review any flagged operation against the runtime and delegate configuration that will load the model.

## TensorRT Scanner

**File types:** `.engine`, `.plan`

This scanner examines NVIDIA TensorRT engine files, which are optimized inference engines for NVIDIA GPUs.

**Key checks:**

- Suspicious file paths (`/tmp/`, `../`) that might indicate unauthorized access
- Embedded shared library references (`.so` files) that could contain malicious code
- Script execution patterns (`exec`, `eval`) that could run arbitrary code
- Unauthorized plugin references that might load malicious extensions

**Why it matters:**
TensorRT engines can reference custom plugins and operations. Investigate whether a flagged plugin is expected and trusted in the runtime that will load the engine.

## Keras H5 Scanner

**File types:** `.h5`, `.hdf5`, `.keras`

This scanner analyzes Keras models stored in HDF5 format.

**Key checks:**

- Unsafe Lambda layers that could contain arbitrary Python code
- Suspicious layer configurations with embedded code
- Custom layers or metrics that might execute malicious code
- Dangerous string patterns in model configurations

**Why it matters:**
Keras models with Lambda layers can contain arbitrary Python code that executes when the model is loaded or run. This could be exploited to execute malicious code on the host system.

## Keras ZIP Scanner

**File types:** `.keras`

This scanner analyzes ZIP-based Keras model files (new `.keras` format introduced in Keras 3).

**Key checks:**

- Unsafe Lambda layers with base64-encoded Python code
- Suspicious layer configurations and custom objects
- Python files or executables embedded in the ZIP archive
- Dangerous patterns in model configuration JSON

**Why it matters:**
The new `.keras` ZIP format stores Lambda layers as base64-encoded functions that execute during inference. Malicious actors could embed arbitrary code in these layers or hide executables within the archive structure.

## ONNX Scanner

**File types:** `.onnx`

This scanner examines ONNX (Open Neural Network Exchange) model files for security issues and integrity problems.

**Key checks:**

- Custom operators that might contain malicious functionality
- External data file references and path traversal attempts
- Tensor size and data integrity validation
- File size mismatches that could indicate tampering

**Why it matters:**
ONNX models can reference external data files and custom operators. Malicious actors could exploit these features to include harmful custom operations or manipulate external data references to access unauthorized files on the system.

## OpenVINO Scanner

**File types:** `.xml`, `.bin` (OpenVINO IR format)

This scanner examines Intel OpenVINO Intermediate Representation (IR) model files.

**Key checks:**

- Suspicious custom layer configurations
- External data references with path traversal attempts
- Malformed XML structure or oversized files
- Dangerous layer types that could access system resources
- Plugin references that might load unauthorized code

**Why it matters:**
OpenVINO models consist of XML topology files and binary weight files. The XML can contain custom layer definitions or external references that could be exploited to execute malicious code or access unauthorized files.

## PyTorch Zip Scanner

**File types:** `.pt`, `.pth`

This scanner examines PyTorch model files, which are ZIP archives containing pickled data.

**Key checks:**

- Malicious pickle files embedded within the PyTorch model
- Python code files included in the model archive
- Executable scripts or binaries bundled with the model
- Suspicious serialization patterns in the embedded pickles

**Why it matters:**
PyTorch models are essentially ZIP archives containing pickled objects, which can include malicious code. The scanner unpacks these archives and applies pickle security checks to the contents.

## ExecuTorch Scanner

**File types:** `.pte`, `.pt` (ExecuTorch archives)

This scanner examines PyTorch ExecuTorch model files designed for mobile and edge deployment.

**Key checks:**

- Embedded pickle files within ExecuTorch archives
- Python code or executables bundled in the archive
- Suspicious serialization patterns
- Custom operators that might contain malicious functionality
- Dangerous metadata or configuration data

**Why it matters:**
ExecuTorch models package PyTorch models for edge devices but can still contain pickled data and embedded code. Mobile deployment environments are often resource-constrained and may have limited security monitoring, making them attractive targets.

## GGUF/GGML Scanner

**File types:** `.gguf`, `.ggml`, `.ggmf`, `.ggjt`, `.ggla`, `.ggsa`

This scanner validates GGUF (GPT-Generated Unified Format) and GGML model files commonly used for large language models like LLaMA, Alpaca, and other quantized models.

**Key checks:**

- **Header validation**: Verifies file format integrity and header structure
- **Metadata security**: Scans JSON metadata for suspicious content and path traversal attempts
- **Tensor integrity**: Validates tensor dimensions, types, and data alignment
- **Resource limits**: Checks sizes against configured limits
- **Compression validation**: Checks for suspicious tensor sizes or compression patterns

**Why it matters:**
Malformed headers, metadata, or tensor dimensions can stress or exploit a parser. A successful structural check does not rule out a parser vulnerability, unsafe metadata handling, or harmful model behavior.

## Joblib Scanner

**File types:** `.joblib`

This scanner analyzes joblib serialized files, which are commonly used by ML libraries for model persistence.

**Key checks:**

- **Compression bomb detection**: Identifies files with suspicious compression ratios that could cause resource exhaustion
- **Embedded pickle analysis**: Decompresses and scans embedded pickle content for malicious code
- **Size limits**: Limits the decompressed size inspected by the scanner
- **Format validation**: Distinguishes between ZIP archives and compressed pickle data

**Why it matters:**
Joblib files can contain compressed pickle data. Decompression and size limits reduce the scanner's exposure to oversized inputs, but they do not make unpickling an unknown file safe.

## Skops Scanner

**File types:** `.skops`, `.pkl` (skops format)

This scanner detects known vulnerabilities in scikit-learn models saved with the skops library.

**Key checks:**

- **CVE-2025-54412**: Remote code execution via malicious sklearn estimator
- **CVE-2025-54413**: Arbitrary code execution through sklearn.compose.ColumnTransformer
- **CVE-2025-54886**: Code execution via callable arguments in estimators
- Version detection for vulnerable skops versions (< 0.12.0)
- Dangerous sklearn components (Pipeline, ColumnTransformer, FunctionTransformer)
- Malicious callable arguments in estimator configurations

**Why it matters:**
Skops versions before 0.12.0 contain multiple critical vulnerabilities allowing remote code execution through specially crafted sklearn estimators. Attackers can embed malicious callables in pipelines, transformers, or estimator parameters that execute when the model is loaded or used.

## Flax/JAX Scanner

**File types:** `.msgpack`, `.flax`, `.orbax`, `.jax`

This scanner analyzes Flax/JAX model files serialized in MessagePack format and other JAX-specific formats.

**Key checks:**

- Suspicious MessagePack structures that could exploit deserializers
- Embedded code objects or executable content
- Malformed or oversized data structures that could cause resource exhaustion
- Potentially dangerous nested objects or recursive structures
- Unusual data types that might indicate tampering

**Why it matters:**
Flax models serialized as msgpack files can potentially contain embedded code or malicious data structures. While MessagePack is generally safer than pickle, it can still be exploited through carefully crafted payloads that target specific deserializer vulnerabilities or cause denial-of-service attacks through resource exhaustion.

## JAX Checkpoint Scanner

**File types:** `.ckpt`, `.checkpoint`, `.orbax-checkpoint`, `.pickle` (when in JAX context)

This scanner analyzes JAX checkpoint files in various serialization formats, including Orbax checkpoints and JAX-specific pickle files.

**Key checks:**

- Dangerous JAX operations like experimental callbacks (`jax.experimental.host_callback.call`)
- Custom restore functions in Orbax checkpoint metadata
- Dangerous pickle opcodes in JAX-serialized files
- Directory-based checkpoint structure validation
- Resource limits to prevent denial-of-service attacks

**Why it matters:**
JAX checkpoints can contain custom restore functions or experimental callbacks that could be exploited. Orbax checkpoints may include metadata with arbitrary restore functions that execute during model loading.

## NumPy Scanner

**File types:** `.npy`, `.npz`

This scanner validates NumPy binary array files for integrity issues and potential security risks.

**Key checks:**

- **Array validation**: Checks array dimensions and data types for malicious manipulation
- **Header integrity**: Validates NumPy file headers and magic numbers
- **Dangerous data types**: Detects potentially harmful data types like object arrays
- **Size validation**: Checks for excessively large arrays
- **Dimension limits**: Checks array dimensions against configured limits

**Why it matters:**
Loading object arrays with pickle enabled can execute code, and oversized dimensions can exhaust resources. Header and size checks do not guarantee that a file is safe to load.

## OCI Layer Scanner

**File types:** `.manifest` (with `.tar.gz` layer references)

This scanner examines OCI (Open Container Initiative) and Docker manifest files that contain embedded model files in compressed layers.

**Key checks:**

- **Layer extraction**: Extracts and scans recognized model files from `.tar.gz` layers
- **Manifest validation**: Parses JSON and YAML manifest formats
- **Recursive scanning**: Applies appropriate scanners to model files found within container layers
- **Path validation**: Checks layer entry paths for traversal

**Why it matters:**
A container layer may contain model files that are easy to miss in a manifest review. Recursive scanning covers the files the scanner can extract and recognize; incomplete or unsupported layers require separate review.

## Manifest Scanner

**File types:** `.json`, `.yaml`, `.yml`, `.xml`, `.toml`, `.config`, etc.

This scanner analyzes model configuration files and manifests.

**Key checks:**

- Blacklisted model names that might indicate known vulnerable models
- Suspicious configuration patterns related to:
  - Network access (URLs, endpoints, webhooks)
  - File system access (paths, directories, file operations)
  - Code execution (commands, scripts, shell access)
  - Credentials (passwords, tokens, secrets)
- Framework-specific patterns in popular ML library configurations

**Why it matters:**
Model configuration files can contain settings that lead to insecure behavior, such as downloading content from untrusted sources, accessing sensitive files, or executing commands.

## Text Scanner

**File types:** `.txt`, `.md`, `.markdown`, `.rst`

This scanner analyzes ML-specific text files like vocabulary lists, README files, and model documentation.

**Key checks:**

- Unusually large text files that may indicate data hiding
- File type identification (vocabulary, labels, documentation)
- Basic content validation for ML-related text files

**Why it matters:**
Text files in ML repositories like vocab.txt, labels.txt, and README files should follow expected patterns. Deviations may indicate tampering or hidden data.

## Jinja2 Template Scanner

**File types:** `.gguf`, `.json`, `.yaml`, `.yml`, `.jinja`, `.j2`, `.template`

This scanner detects template injection vulnerabilities in Jinja2 templates embedded in model files and configurations.

**Key checks:**

- Server-side template injection (SSTI) patterns
- Dangerous Jinja2 filters or functions (e.g., `eval`, `exec`, `import`)
- Unrestricted variable access that could leak sensitive data
- Code execution patterns in template expressions
- CVE-2024-34359 exploitation in GGUF chat templates

**Why it matters:**
Rendering an untrusted template in a vulnerable or overly privileged environment can expose data or execute code. CVE-2024-34359 concerns malicious chat templates in affected llama-cpp-python versions; a suspicious pattern alone does not prove exploitation.

## Metadata Scanner

**File types:** `README.md`, `MODEL_CARD.md`, `METADATA.md`, model card files

This scanner analyzes model documentation and metadata files for security concerns.

**Key checks:**

- Embedded credentials or API keys in documentation
- Suspicious URLs or download links
- References to malicious code repositories
- Known vulnerable model versions or components
- Misleading or deceptive model descriptions
- Missing or inadequate security disclosures

**Why it matters:**
Model documentation often contains setup instructions, example code, and configuration that may reference malicious resources or expose sensitive information. Attackers can embed malicious download links or credentials in README files that users may execute without careful review.

## PyTorch Binary Scanner

**File types:** `.bin` (raw PyTorch tensor files)

This scanner examines raw PyTorch binary tensor files that contain serialized weight data. It performs binary content scanning to detect various threats.

**Key checks:**

- Embedded code patterns (imports, function calls, eval/exec)
- Executable file signatures (Windows PE with DOS stub validation, Linux ELF, macOS Mach-O)
- Shell script shebangs that might indicate embedded scripts
- Blacklisted patterns specified in configuration
- Suspiciously small files that might not be valid tensor data
- Validation of tensor structure
- PE file detection with MS-DOS stub signature validation

**Why it matters:**
While `.bin` files typically contain raw tensor data, attackers could embed malicious code or executables within these files. The scanner performs deep content analysis with PE file detection (including DOS stub validation) to detect such threats.

## ZIP Archive Scanner

**File types:** `.zip`, `.npz`

This scanner examines ZIP archives and their contents recursively.

**Key checks:**

- **Directory traversal attacks:** Detects entries with paths containing ".." or absolute paths that could overwrite system files
- **Zip bombs:** Identifies files with suspicious compression ratios (>100x) that could cause resource exhaustion
- **Nested archives:** Scans nested ZIP files up to a configurable depth
- **Malicious content:** Each file within the archive is scanned with its appropriate scanner (e.g., pickle files with PickleScanner)
- **Resource limits:** Limits the number and size of entries inspected

**Why it matters:**
Archive entries can attempt path traversal or consume excessive resources. A scan does not certify that a different extraction tool, configuration, or runtime can process the archive safely.

## TAR Scanner

**File types:** `.tar`, `.tar.gz`, `.tgz`, `.tar.bz2`

This scanner examines TAR archives and their contents recursively.

**Key checks:**

- Directory traversal attacks with paths containing ".." or absolute paths
- Symlink attacks that could point to sensitive system files
- TAR bombs with excessive file counts or decompression ratios
- Malicious content within archived files (scans with appropriate scanners)
- Resource limits to prevent denial-of-service attacks

**Why it matters:**
TAR archives are commonly used in Linux environments and container images to distribute models. They can contain symlinks that point outside the extraction directory, potentially allowing access to sensitive files. TAR bombs can exhaust system resources during extraction.

## 7-Zip Scanner

**File types:** `.7z`

This scanner examines 7-Zip archives and their contents.

**Key checks:**

- Directory traversal attacks in entry paths
- Compression bombs with suspicious ratios
- Encrypted archives that might hide malicious content
- Nested archives to prevent infinite recursion
- Resource limits for memory and CPU usage
- Malicious content within archived files

**Why it matters:**
High compression ratios and encrypted entries can limit inspection. Review skipped or incomplete checks before relying on the result.

## Weight Distribution Scanner

**File types:** `.pt`, `.pth`, `.h5`, `.keras`, `.hdf5`, `.pb`, `.onnx`, `.safetensors`

This scanner looks for statistical anomalies in neural network weight distributions.

**Key checks:**

- **Outlier neurons:** Detects output neurons with abnormally high weight magnitudes using Z-score analysis
- **Dissimilar weight vectors:** Identifies neurons whose weight patterns are significantly different from others in the same layer (using cosine similarity)
- **Extreme weight values:** Flags neurons containing unusually large individual weight values that deviate from the layer's distribution
- **Final layer focus:** Prioritizes analysis of classification heads and output layers where backdoors are typically implemented

**Configuration options:**

- `z_score_threshold`: Controls sensitivity for outlier detection (default: 3.0, higher for LLMs)
- `cosine_similarity_threshold`: Minimum similarity required between neurons (default: 0.7)
- `weight_magnitude_threshold`: Threshold for extreme weight detection (default: 3.0 standard deviations)
- `llm_vocab_threshold`: Vocabulary size threshold to identify LLM models (default: 10,000)
- `enable_llm_checks`: Whether to perform checks on large language models (default: false)

**Why it matters:**
Unusual weights can guide further investigation, but benign models can also have outliers. An anomaly does not establish a backdoor, trigger, tampering, or malicious intent, and a scan with no anomalies does not rule them out.

**Special handling for LLMs:**
Large language models with vocabulary layers (>10,000 outputs) use more conservative thresholds due to their naturally varied weight distributions. LLM checking is disabled by default but can be enabled via configuration.

## SafeTensors Scanner

**File types:** `.safetensors`, `.bin` (when containing SafeTensors data)

This scanner examines SafeTensors format files, which are designed to be a safer alternative to pickle files.

**Key checks:**

- **Header validation**: Verifies SafeTensors format structure and JSON header integrity
- **Metadata security**: Scans metadata for suspicious content, encoded payloads, and unusually large sections
- **Tensor validation**: Validates tensor offsets, sizes, and data type consistency
- **Offset integrity**: Ensures tensor data offsets are contiguous and within file bounds

**Why it matters:**
SafeTensors avoids pickle's arbitrary object deserialization, but parsers and applications still handle untrusted headers and metadata. Structural validation does not guarantee that a parser or downstream use is safe.

## PaddlePaddle Scanner

**File types:** `.pdmodel`, `.pdiparams`

This scanner examines PaddlePaddle model files, including model definitions and parameter files.

**Key checks:**

- Suspicious operations in model definitions
- Embedded pickle data within PaddlePaddle files
- Custom operators that might contain malicious code
- Dangerous configuration patterns
- Executable content or embedded scripts

**Why it matters:**
PaddlePaddle models can contain custom operators and may use pickle serialization internally. Malicious actors could embed harmful code in model definitions or exploit custom operators to execute unauthorized operations.

## XGBoost Scanner

**File types:** `.bst`, `.model`, `.json`, `.ubj`

This scanner examines XGBoost model files in binary, JSON, and UBJSON formats.

**Key checks:**

- Suspicious custom objectives or evaluation metrics
- Embedded code in JSON configurations
- Malformed model structures
- Dangerous callback functions
- Path traversal in external feature maps
- Pickle-based custom functions in binary models

**Why it matters:**
XGBoost models can include custom Python functions for objectives, metrics, and callbacks. In binary format, these are often pickled, inheriting pickle security risks. JSON formats can contain embedded code strings or references to malicious external resources.

## PMML Scanner

**File types:** `.pmml`

This scanner performs security checks on PMML (Predictive Model Markup Language) files to detect potential XML External Entity (XXE) attacks, malicious scripts, and suspicious external references.

**Key checks:**

- **XXE Attack Prevention**: Detects `<!DOCTYPE`, `<!ENTITY`, `<!ELEMENT`, and `<!ATTLIST` declarations that could enable XML External Entity attacks
- **Safe XML Parsing**: Uses defusedxml when available for secure XML parsing; warns when using unsafe parsers
- **Malicious Content Detection**: Scans for suspicious patterns like `<script>`, `eval()`, `exec()`, system commands, and imports
- **External Resource References**: Identifies suspicious URLs (HTTP, HTTPS, FTP, file://) in model content
- **PMML Structure Validation**: Validates PMML version and root element structure
- **Extension Element Analysis**: Performs deep inspection of `<Extension>` elements which can contain arbitrary content

**Security features:**

- **XML Security**: Uses defusedxml library when available to prevent XXE and billion laughs attacks
- **Content Scanning**: Recursive analysis of all element text content and attributes for malicious patterns
- **Well-formedness Validation**: Ensures XML structure integrity and UTF-8 encoding compliance

**Why it matters:**
PMML is XML-based, so parser settings and extension handling matter. The checks can flag suspicious declarations or content; they do not establish that the model is free of threats or that it will function correctly.

## Auto Format Detection

ModelAudit inspects file signatures and content when an extension is ambiguous. A `.bin` file, for example, may contain:

- **Pickle format**: Detected by pickle protocol magic bytes (\x80\x02, \x80\x03, etc.)
- **SafeTensors format**: Detected by JSON header structure and metadata patterns
- **ONNX format**: Detected by ONNX protobuf signatures
- **PyTorch ZIP format**: Detected by ZIP magic bytes (PK headers)
- **Raw PyTorch tensors**: Default for `.bin` files without other recognizable signatures

**Detection Features:**

- **Magic byte analysis**: Reads file headers to determine actual format regardless of extension
- **Content-based routing**: Automatically applies the most appropriate scanner based on detected format
- **Multi-format support**: Handles cases where files might be misnamed or have generic extensions
- **Fallback handling**: Gracefully handles unknown formats with generic binary scanning

Detection can route a `.bin` file to a format-specific scanner rather than treating it as raw binary. Check scan output for unknown formats, skipped files, or detection errors.

## License Checking and Compliance

ModelAudit can report license text and metadata it recognizes. A detected label is evidence to review against the actual license, component, intended use, and distribution; it is not a legal determination or proof of compliance.

**Key features:**

- **License Detection**: Scans headers, LICENSE files, and metadata for license information
- **AGPL Warnings**: Alerts about network copyleft obligations
- **Commercial Restrictions**: Identifies non-commercial licenses
- **Unlicensed Content**: Flags large datasets without clear licensing
- **SBOM Generation**: Creates CycloneDX-compliant Software Bill of Materials

**Example warnings:**

- An AGPL identifier may require review of source-availability obligations for the intended network use.
- A NonCommercial license identifier may restrict the intended commercial use.

**Generate SBOM:**

```bash
promptfoo scan-model ./models/ --sbom model-sbom.json
```

The SBOM includes component information, license metadata, risk scores, and copyright details in CycloneDX format.

**Why it matters:**
License obligations depend on the exact terms and use. Ask the appropriate legal or licensing owner to review flagged components and missing license information.

## Network Communication Detection

ModelAudit can flag network-related strings, imports, and function references that warrant investigation:

**Detection capabilities:**

- **URL patterns**: HTTP(S), FTP, SSH, WebSocket URLs embedded in model data
- **IP addresses**: Both IPv4 and IPv6 addresses that could indicate hardcoded endpoints
- **Domain names**: Suspicious domain patterns that might be C&C servers
- **Network libraries**: Imports of socket, urllib, requests, and 50+ other network libraries
- **Network functions**: Calls to urlopen, socket.connect, requests.get, and other network operations
- **C&C patterns**: Known command & control patterns like beacon_url, callback_url, exfil_endpoint
- **Port numbers**: Common and suspicious port numbers for various protocols

**Why it matters:**
Malicious models could contain embedded network communication code to:

- Exfiltrate sensitive data from the deployment environment
- Download additional payloads or updates
- Establish command & control channels
- Report telemetry to unauthorized servers

## Secrets Detection

ModelAudit scans for embedded credentials and sensitive information:

Findings can themselves contain sensitive strings. Restrict report access and inspect any export or share operation before distributing results.

**Detection patterns:**

- **API Keys**: AWS, Azure, GCP, OpenAI, and other service API keys
- **Tokens**: JWT tokens, OAuth tokens, GitHub tokens, etc.
- **Passwords**: Hardcoded passwords and authentication strings
- **Private Keys**: SSH keys, SSL certificates, cryptographic keys
- **Database Credentials**: Connection strings with embedded passwords
- **Webhook URLs**: Slack, Discord, and other webhook endpoints

**Why it matters:**
Credentials embedded in models could:

- Expose production infrastructure access
- Lead to unauthorized cloud resource usage
- Enable lateral movement in compromised systems
- Result in data breaches or compliance violations

## JIT/Script Detection

ModelAudit detects Just-In-Time compilation and script execution patterns:

**Detection capabilities:**

- **TorchScript**: Embedded TorchScript code that could execute arbitrary operations
- **ONNX Custom Ops**: Custom operators that might contain malicious functionality
- **TensorFlow Eager Execution**: Dynamic execution patterns in TF models
- **Compilation Patterns**: eval(), exec(), compile() calls in various contexts
- **Script Injections**: JavaScript, Python, or shell script injection attempts

**Why it matters:**
JIT-compiled code can:

- Bypass static analysis security checks
- Execute arbitrary code at runtime
- Modify model behavior dynamically
- Access system resources without detection

## HuggingFace URL Support

ModelAudit fetches model files through `huggingface-hub` before inspecting them. Review the repository, revision, access token, download size, and local cache or temporary-file handling for your installed release. The scan can report skipped, unsupported, or incomplete files.

**Supported URL formats:**

- `https://huggingface.co/user/model`
- `https://hf.co/user/model`
- `hf://user/model`

This feature requires the `huggingface-hub` package to be installed.
