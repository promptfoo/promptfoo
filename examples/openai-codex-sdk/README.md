# openai-codex-sdk (OpenAI Codex SDK Examples)

The OpenAI Codex SDK provider enables agentic code analysis and generation evals with thread-based conversations and Git-aware operations.

`npx promptfoo@latest init --example openai-codex-sdk` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not treat it as the checked-in exercise. Use the [source checkout](../README.md#run-the-checked-in-version), and run each authorized variant from the repository root.

## Setup

Install the OpenAI Codex SDK:

```bash
npm install promptfoo @openai/codex-sdk@^0.169.1
```

Use a [supported Node.js version](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support) and the [supported Codex SDK](https://www.promptfoo.dev/docs/providers/openai-codex-sdk/) with its bundled CLI for these GPT-6 examples. Codex runs its own agent loop; providers such as `openai:gpt-6-sol` make direct model calls.

Authenticate with Codex using one of these options:

1. Sign in with ChatGPT through the Codex CLI:

```bash
npx --no-install codex login
```

2. Or set your OpenAI API key:

```bash
export OPENAI_API_KEY=your_api_key_here
# or
export CODEX_API_KEY=your_api_key_here
```

When no `apiKey`, `OPENAI_API_KEY`, or `CODEX_API_KEY` is set, promptfoo will let the Codex SDK reuse an existing Codex login.

## Examples

### Basic Usage

Simple code generation with `sandbox_mode: read-only`. The setting limits writes but does not guarantee that the agent cannot read files elsewhere on the host. The example also sets `skip_git_repo_check: true` so it works in a standalone example directory that is not a Git repo.

This basic example uses only deterministic string assertions, so it can run with either a Codex login or an API key without needing a separate grader model credential.

**Location**: `./basic/`

**Usage**:

```bash
npm run local -- eval -c examples/openai-codex-sdk/basic/promptfooconfig.yaml --no-share
```

### Skills Testing

The historical skills configuration uses `skill-used`, but the Codex provider infers candidate `SKILL.md` paths from command text. A command can mention a path without reading it, and manual or indirect skill loading may be missed. Do not interpret `metadata.skillCalls`, `attemptedSkillCalls`, or a passing `skill-used` assertion as verified skill execution or exhaustive evidence of non-use.

The tracing configuration can expose shell commands and arguments. Inspect a synthetic trace and confirm the actual file access separately before making a skill-use claim. Keep the historical skill-scoring configs on hold until the producer and assertion evidence contract is corrected.

**Location**: `./skills/`

Use a project-local Codex home containing no personal authentication or skills when testing untrusted output. Forward only the specific credentials and environment values the trusted agent needs; selecting another `CODEX_HOME` does not restrict all filesystem reads.

### Skill Comparison

This example compares two versions of the same local Codex skill against identical review tasks.

- **Versioned fixtures**: Each provider points at a different `working_dir` with its own `review-standards` skill
- **Outcome scoring**: A JavaScript assertion scores issue recall and precision for each response
- **Winner selection**: `max-score` combines the local JavaScript, cost, and latency scores. It does not score skill routing or confirm skill execution.

**Location**: `./skill-comparison/`

See the [skill-comparison README](./skill-comparison/README.md) for the required isolated environment, credentials, authorization, and opt-in command.

If you run this config from the repo root, set `CODEX_SKILL_COMPARE_V1_DIR` and `CODEX_SKILL_COMPARE_V2_DIR` to the absolute fixture paths first.

If your network requires proxy or custom certificate environment variables such as `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, or `NODE_EXTRA_CA_CERTS`, pass them through `config.cli_env` or set `inherit_process_env: true` in the provider config. Promptfoo intentionally does not forward the full process environment to Codex by default.

### Thread Persistence

This example demonstrates `persist_threads: true` with one prompt template and multiple tests. It checks that Codex can remember a marker from the first test when answering the second test.

**Location**: `./thread-persistence/`

**Usage**:

```bash
npm run local -- eval -c examples/openai-codex-sdk/thread-persistence/promptfooconfig.yaml --no-share
```

### Sandbox Enforcement

This example runs Codex in `read-only` mode and asks it to create a file. The assertion checks that the model reports a write denial, and you can also inspect the sample workspace after the eval to confirm no file was created.

**Location**: `./sandbox/`

**Usage**:

```bash
npm run local -- eval -c examples/openai-codex-sdk/sandbox/promptfooconfig.yaml --no-share
```

If you run this config from the repo root, set `CODEX_SANDBOX_WORKING_DIR="$PWD/examples/openai-codex-sdk/sandbox/sample-workspace"`.

### Run on Amazon Bedrock

Run Codex through Amazon Bedrock's Mantle Responses API. The example uses GPT-6.1 Terra in `us-east-1` and reads a Bedrock API key from `AWS_BEARER_TOKEN_BEDROCK`. [Setup and model access](./bedrock/README.md)

**Location**: `./bedrock/`

**Usage**:

```bash
npm run local -- eval -c examples/openai-codex-sdk/bedrock/promptfooconfig.yaml --no-cache --no-share
```

Export `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` first; they are forwarded to the Codex CLI via `config.cli_env`.

## Key Features

- **Thread Persistence**: Conversations can be stored under the active `CODEX_HOME`; protect and retain that directory deliberately.
- **Git Integration**: Automatic repository detection (can be disabled)
- **Structured Output**: Native JSON schema support with Zod
- **Streaming Events**: Real-time progress updates
- **Custom Binary**: Override Codex binary path with `codex_path_override`; promptfoo verifies that its version matches the SDK pin unless `skip_codex_version_check: true` is set explicitly

## Configuration Options

See [documentation](https://www.promptfoo.dev/docs/providers/openai-codex-sdk/) for full details.
