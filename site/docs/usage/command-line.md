---
title: Command Line
sidebar_position: 10
sidebar_label: Command line
description: 'Explore promptfoo CLI commands for LLM testing: run evals, generate datasets, scan models for vulnerabilities, and automate workflows from the terminal.'
---

# Command line

The `promptfoo` command line utility includes these command groups:

- `init [directory]` - Initialize a new project with prompts, providers, and test cases.
- `eval` - Evaluate prompts and models. This is the command you'll be using the most!
  - `eval setup`
- `view` - Start a browser UI for visualization of results.
- `share [id]` - Create a URL that can be shared online for an eval or model audit.
- `auth` - Manage authentication for cloud features.
  - `auth login`
  - `auth logout`
  - `auth whoami`
  - `auth can-create-targets`
  - `auth teams`
- `cache` - Manage cache.
  - `cache clear`
- `code-scans` - Scan code changes for LLM security vulnerabilities.
  - `code-scans run`
- `config` - Edit configuration settings.
  - `config get`
  - `config set`
  - `config unset`
- `debug` - Display debug information for troubleshooting.
- `generate` - Generate data.
  - `generate dataset`
  - `generate redteam`
  - `generate assertions`
- `list` - List various resources like evals, prompts, and datasets.
  - `list evals`
  - `list prompts`
  - `list datasets`
- `logs` - View promptfoo log files.
  - `logs [file]`
  - `logs list`
- `mcp` - Start a Model Context Protocol (MCP) server to expose promptfoo tools to AI agents and development environments.
- `online` - Grade live coding agent turns captured by agent hooks.
  - `online capture`
  - `online watch`
- `optimize` - Improve one configured prompt against one configured provider.
- `scan-model` - Scan ML models for security vulnerabilities.
- `show [id]` - Show details of a specific resource (eval, prompt, or dataset).
- `delete <id>` - Delete an eval by ID; accepts `latest` or `all`.
- `retry <evalId>` - Retry ERROR results from a previous eval in place.
- `validate` - Validate a promptfoo configuration file.
  - `validate config`
  - `validate target`
- `feedback <message>` - Send feedback to the Promptfoo developers.
- `import <filepath>` - Import a Promptfoo eval JSON export or OpenAI Evals dashboard JSONL export.
- `export` - Export eval records or logs.
  - `export eval <evalId>`
  - `export logs`
- `redteam` - Red team LLM applications.
  - `redteam init`
  - `redteam setup`
  - `redteam run`
  - `redteam discover`
  - `redteam generate`
  - `redteam poison`
  - `redteam eval`
  - `redteam report`
  - `redteam plugins`

## Common Options

Most commands support the following common options:

| Option                          | Description                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------------- |
| `--env-file, --env-path <path>` | Path to a `.env` file. Repeat the flag or use comma-separated values for multiple files. |
| `-v, --verbose`                 | Show debug logs                                                                          |
| `--help`                        | Display help                                                                             |

:::note

For `promptfoo eval`, `-v` is the short form of `--vars`, not `--verbose`. Use the long form (`--verbose`) or set `LOG_LEVEL=debug` to enable debug logs during eval runs.

:::

### Multiple Environment Files

You can load multiple `.env` files. Later files override values from earlier ones:

```bash
# Repeated flags
promptfoo eval --env-file .env --env-file .env.local

# Comma-separated
promptfoo eval --env-file .env,.env.local
```

All specified files must exist or an error is thrown.

Without `--env-file`, promptfoo loads `.env` from the current directory if it exists, and values already set in your shell take precedence over the file. Three environment variables change that default: `DOTENV_PATH` names a different file, `DOTENV_OVERRIDE=true` lets the file override your shell, and `DOTENV_ENCODING` sets its encoding. The older `DOTENV_CONFIG_PATH`, `DOTENV_CONFIG_OVERRIDE`, and `DOTENV_CONFIG_ENCODING` names are used when the newer one is unset. Files passed with `--env-file` are loaded afterwards and always override both.

## `promptfoo eval`

By default the `eval` command will read the `promptfooconfig.yaml` configuration file in your current directory. But, if you're looking to override certain parameters you can supply optional arguments:

| Option                               | Description                                                                                                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-a, --assertions <path>`            | Path to assertions file                                                                                                                                                               |
| `-c, --config <paths...>`            | Path to configuration file(s). Automatically loads promptfooconfig.yaml                                                                                                               |
| `--delay <number>`                   | Delay between each test (in milliseconds)                                                                                                                                             |
| `--description <description>`        | Description of the eval run                                                                                                                                                           |
| `--filter-failing <path or id>`      | Filter tests that failed in a previous eval (by file path or eval ID)                                                                                                                 |
| `--filter-failing-only <path or id>` | Filter tests that had assertion failures in a previous eval, excluding errors                                                                                                         |
| `--filter-errors-only <path or id>`  | Filter tests that resulted in errors in a previous eval                                                                                                                               |
| `-n, --filter-first-n <number>`      | Only run the first N tests                                                                                                                                                            |
| `--filter-range <start:end>`         | Only run tests whose zero-based index is in the range. The end index is exclusive.                                                                                                    |
| `--filter-sample <number>`           | Only run a random sample of N tests                                                                                                                                                   |
| `--filter-sample-seed <number>`      | Numeric seed used to make `--filter-sample` select the same tests on repeated runs                                                                                                    |
| `--filter-metadata <key=value>`      | Filter tests by metadata substring. Commas separate OR values (`\,` is a comma); repeated flags use AND.                                                                              |
| `--filter-pattern <pattern>`         | Only run tests whose description matches the regex pattern                                                                                                                            |
| `--filter-prompts <pattern>`         | Only run tests with prompts whose id or label matches the regex pattern                                                                                                               |
| `--filter-providers <providers>`     | Only run tests with these providers (regex match on provider `id` or `label`)                                                                                                         |
| `--filter-targets <targets>`         | Only run tests with these targets (alias for --filter-providers)                                                                                                                      |
| `--grader <provider>`                | Model that will grade outputs                                                                                                                                                         |
| `-j, --max-concurrency <number>`     | Maximum number of concurrent API calls                                                                                                                                                |
| `--model-outputs <path>`             | Path to JSON containing list of LLM output strings                                                                                                                                    |
| `--safe-mode`                        | Reject inline JavaScript assertions and shared transforms. [Limited guard, not a sandbox](/docs/configuration/expected-outputs/javascript#restrict-inline-assertions-and-transforms). |
| `--no-cache`                         | Do not read or write results to disk cache                                                                                                                                            |
| `--no-progress-bar`                  | Do not show progress bar                                                                                                                                                              |
| `--no-table`                         | Do not output table in CLI                                                                                                                                                            |
| `--no-write`                         | Do not write results to promptfoo directory                                                                                                                                           |
| `--resume [evalId]`                  | Resume a paused/incomplete eval. If `evalId` is omitted, resumes latest                                                                                                               |
| `--retry-errors`                     | Retry all ERROR results from the latest eval                                                                                                                                          |
| `-o, --output <paths...>`            | Path(s) to output file (csv, txt, json, jsonl, yaml, yml, html, xml, junit.xml)                                                                                                       |
| `-p, --prompts <paths...>`           | Paths to prompt files (.txt)                                                                                                                                                          |
| `--prompt-prefix <path>`             | Prefix prepended to every prompt                                                                                                                                                      |
| `--prompt-suffix <path>`             | Suffix appended to every prompt                                                                                                                                                       |
| `-r, --providers <name or path...>`  | Provider names or paths to custom API caller modules                                                                                                                                  |
| `--remote`                           | Force remote inference wherever possible (used for red teams)                                                                                                                         |
| `--repeat <number>`                  | Number of times to run each test                                                                                                                                                      |
| `--share`                            | Create a shareable URL                                                                                                                                                                |
| `--no-share`                         | Do not create a shareable URL, this overrides the config file                                                                                                                         |
| `--suggest-prompts <number>`         | Generate N new prompts and append them to the prompt list                                                                                                                             |
| `--tag <key=value>`                  | Set an eval tag. Can be specified multiple times; CLI tags override config tags.                                                                                                      |
| `--table`                            | Output table in CLI                                                                                                                                                                   |
| `--table-cell-max-length <number>`   | Truncate console table cells to this length                                                                                                                                           |
| `-t, --tests <path>`                 | Path to CSV with test cases                                                                                                                                                           |
| `--var <key=value>`                  | Set a variable in key=value format                                                                                                                                                    |
| `-v, --vars <path>`                  | Path to CSV with test cases (alias for --tests)                                                                                                                                       |
| `-w, --watch`                        | Watch for changes in config and re-run                                                                                                                                                |
| `-x, --extension <paths...>`         | Extension hooks to run, such as `file://handler.js:afterAll`                                                                                                                          |

When `--filter-failing`, `--filter-failing-only`, or `--filter-errors-only` uses a `.json` export, `promptfoo eval` exits with code 1 if the file is missing, unreadable, or malformed.

Use `--tag` for run-specific eval tags that should not change `promptfooconfig.yaml`:

```sh
promptfoo eval --tag env=ci --tag run-id=$CI_RUN_ID
```

For export examples and format-specific guidance, see [output formats](/docs/configuration/outputs).

Use a `.jsonl` output path to review completed rows during a long eval:

```sh
promptfoo eval --output results.jsonl
# In a second terminal, after the file appears:
tail -f results.jsonl
```

On PowerShell, use `Get-Content results.jsonl -Wait` to follow the file. Read the final file after the eval completes for verdicts from comparison assertions such as `select-best`.

When `--filter-failing`, `--filter-failing-only`, or `--filter-errors-only` recovers a runtime-generated test from saved results, its test-level `threshold` is preserved for the rerun. Tests that match the current configuration use the threshold from that configuration.

Use `--filter-range` to shard or rerun a stable slice of test cases by index. The first test has index `0`, the `start` index is included, and the `end` index is excluded:

```sh
promptfoo eval --filter-range 0:100   # tests 0 through 99
promptfoo eval --filter-range 100:200 # tests 100 through 199
promptfoo eval --filter-range 200:    # tests 200 through the end
promptfoo eval --filter-range :50     # first 50 tests
```

Range is applied before `--repeat` expansion, so `--filter-range 0:5 --repeat 3` runs 15 evaluations across the same 5 tests. When combined with other filters (`--filter-pattern`, `--filter-metadata`, etc.), range slices the post-filter list.

When resuming an eval, promptfoo reuses the range saved with the original run so test indices stay stable. A `--filter-range` flag passed on resume is ignored (with a warning) and other transient filters from the original run are not restored, so resume is most predictable when range was the only selection filter.

The `eval` command will return exit code `100` when there is at least 1 test case failure or when the pass rate is below the threshold set by `PROMPTFOO_PASS_RATE_THRESHOLD`. It will return exit code `1` for any other error. The exit code for failed tests can be overridden with environment variable `PROMPTFOO_FAILED_TEST_EXIT_CODE`.

### Pause and Resume

```sh
promptfoo eval --resume            # resumes the latest eval
promptfoo eval --resume <evalId>   # resumes a specific eval
```

- On resume, promptfoo reuses the original run's effective runtime options (e.g., `--delay`, `--no-cache`, `--max-concurrency`, `--repeat`), skips completed test/prompt pairs, ignores CLI flags that change test ordering to keep indices aligned, and disables watch mode.
- When using `--resume` or `--retry-errors`, pass `--output` to choose report destinations for that run. Promptfoo also updates the original JSONL streams and retains the saved output paths for future runs.
- If a red-team strategy is interrupted after completing a target request, promptfoo retains its output and usage as an interrupted error result. Resume skips that result to avoid repeating completed target actions. Use `--retry-errors` to explicitly run the case again.

### Retry Errors

```sh
promptfoo eval --retry-errors      # retries all ERROR results from the latest eval
```

- The retry errors feature automatically finds ERROR results from the latest eval and re-runs only those test cases. This is useful when evals fail due to temporary network issues, rate limits, or API errors.
- **Data safety**: If the retry fails, your original ERROR results are preserved. Old ERROR results are only removed after the retry succeeds. You can safely run `--retry-errors` again if it fails.
- Cannot be used together with `--resume` or `--no-write` flags.
- Uses the original eval's configuration and runtime options to ensure consistency.

## `promptfoo optimize`

Improve one configured prompt against one configured provider. The optimizer runs a baseline eval, proposes prompt candidates from observed failures and prior scores, evaluates those candidates, and prints the strongest prompt it found.

```sh
promptfoo optimize
promptfoo optimize -c path/to/promptfooconfig.yaml
promptfoo optimize --prompt-index 1 --provider-index 0
promptfoo optimize --validation-split 0.2
```

The default config is loaded implicitly when `-c` is omitted. Optimization
targets one resolved prompt/provider pair at a time.

| Option                          | Description                                                                                                  | Default                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------- |
| `-c, --config <path>`           | Path to the configuration file                                                                               | `promptfooconfig.yaml` |
| `--prompt-index <index>`        | Zero-based resolved prompt index to optimize                                                                 | `0`                    |
| `--provider-index <index>`      | Zero-based resolved provider index to optimize against                                                       | `0`                    |
| `--validation-split <fraction>` | Hold out up to half of the configured test cases for validation scoring while search uses the remaining set. | none                   |

When `--validation-split` is omitted, optimization uses the full eval set and
may overfit to the configured cases.
Validation splitting requires explicit `tests`; configs that use `scenarios`
must be expanded into explicit test cases first.

See [Prompt Optimization](/docs/usage/prompt-optimization) for workflow guidance,
target selection details, and validation split recommendations.

## `promptfoo init [directory]`

Set up a new promptfoo project with prompts, providers, and test cases. The directory can be absolute or relative to the current working directory. With `--no-interactive`, running init again replaces `promptfooconfig.yaml` and `README.md` in that directory.

| Option             | Description                    |
| ------------------ | ------------------------------ |
| `directory`        | Directory to create files in   |
| `--no-interactive` | Do not run in interactive mode |
| `--example [name]` | Download an example project    |

## `promptfoo view`

Start a browser UI for visualization of results.

| Option                         | Description                               |
| ------------------------------ | ----------------------------------------- |
| `[directory]`                  | Promptfoo output/config directory to view |
| `-p, --port <number>`          | Port number for the local server          |
| `-y, --yes`                    | Skip confirmation and auto-open the URL   |
| `-n, --no`                     | Skip confirmation and do not open the URL |
| `--filter-description <regex>` | Deprecated; accepted but ignored          |

If you've used `PROMPTFOO_CONFIG_DIR` to override the promptfoo output directory, run `promptfoo view [directory]`.

For a viewer on your own machine, run `PROMPTFOO_VIEWER_LOOPBACK=true PROMPTFOO_VIEWER_STRICT_ORIGINS=true promptfoo view`. Both settings are optional. Leave loopback mode off if Docker port publishing, LAN clients, or a proxy in another container needs to reach the viewer.

Strict mode checks the Origin header on HTTP reads, preflights, writes, Socket.IO polling, and WebSocket upgrades. It accepts HTTP requests between known localhost aliases on the viewer's listening port. For other hostnames, HTTPS, remapped ports, or a separate frontend, set `PROMPTFOO_CSRF_ALLOWED_ORIGINS` to the exact browser origin, such as `https://viewer.example.com`, before enabling strict mode. Use comma-separated origins without paths or trailing slashes.

For requests without an Origin header, strict mode requires a local Host on the listening port or the host and port of a listed origin. If a proxy rewrites Host, preserve the public Host or include the internal origin. When either viewer setting is enabled, setup and report commands only reuse a viewer with matching settings. Restart it or select another port if the settings differ. Keep authentication and host validation at the proxy for shared deployments.

## `promptfoo share [id]` {#promptfoo-share-evalid}

Create a URL that can be shared online. If no ID is provided, promptfoo shares the most recent eval or model audit. An eval recorded by [`promptfoo online watch`](#promptfoo-online) is only shared when its ID is given.

| Option        | Description                         |
| ------------- | ----------------------------------- |
| `--show-auth` | Include auth info in the shared URL |

## `promptfoo cache`

Manage cache.

| Option  | Description     |
| ------- | --------------- |
| `clear` | Clear the cache |

## `promptfoo feedback <message>`

Send feedback to the promptfoo developers.

| Option    | Description      |
| --------- | ---------------- |
| `message` | Feedback message |

## `promptfoo list`

List various resources like evals, prompts, and datasets.

| Subcommand | Description   |
| ---------- | ------------- |
| `evals`    | List evals    |
| `prompts`  | List prompts  |
| `datasets` | List datasets |

| Option       | Description                                                     |
| ------------ | --------------------------------------------------------------- |
| `-n`         | Show the first n records, sorted by descending date of creation |
| `--ids-only` | Show only IDs without descriptions                              |

## `promptfoo logs`

View promptfoo log files directly from the command line.

| Option                 | Description                                | Default |
| ---------------------- | ------------------------------------------ | ------- |
| `[file]`               | Log file to view (name, path, or partial)  | latest  |
| `--type <type>`        | Log type: `debug`, `error`, or `all`       | `all`   |
| `-n, --lines <num>`    | Number of lines to display from end (tail) |         |
| `--head <num>`         | Number of lines to display from start      |         |
| `-f, --follow`         | Follow log file in real-time               | `false` |
| `-l, --list`           | List available log files                   | `false` |
| `-g, --grep <pattern>` | Filter lines matching pattern (regex)      |         |
| `--no-color`           | Disable syntax highlighting                |         |

### `promptfoo logs list`

List available log files in the logs directory.

| Option          | Description                          | Default |
| --------------- | ------------------------------------ | ------- |
| `--type <type>` | Log type: `debug`, `error`, or `all` | `all`   |

### Examples

```sh
# View most recent log file (or current session's log if run during a CLI session)
promptfoo logs

# View last 50 lines
promptfoo logs -n 50

# View first 20 lines
promptfoo logs --head 20

# Follow log in real-time (like tail -f)
promptfoo logs -f

# List all available log files
promptfoo logs --list

# View a specific log file by name or partial match
promptfoo logs promptfoo-debug-2024-01-15_10-30-00.log
promptfoo logs 2024-01-15

# View error logs only
promptfoo logs --type error

# Filter logs by pattern (case-insensitive regex)
promptfoo logs --grep "error|warn"
promptfoo logs --grep "openai"
```

Log files are stored in `~/.promptfoo/logs` by default. Set `PROMPTFOO_LOG_DIR` to use a custom directory.

## `promptfoo code-scans run [repo-path]`

Scan code changes for LLM security vulnerabilities.

| Option                            | Description                                              |
| --------------------------------- | -------------------------------------------------------- |
| `[repo-path]`                     | Repository path to scan                                  |
| `--api-key <key>`                 | Promptfoo API key for authentication                     |
| `--base <ref>`                    | Base branch or commit to compare against                 |
| `--compare <ref>`                 | Compare branch or commit                                 |
| `-c, --config <path>`             | Path to code scan config file                            |
| `--api-host <url>`                | Promptfoo API host URL                                   |
| `--diffs-only`                    | Scan only PR diffs, skip filesystem exploration          |
| `--json`                          | Output results as JSON                                   |
| `-f, --format <format>`           | Output format: `text`, `json`, or `sarif`                |
| `--github-pr <owner/repo#number>` | GitHub PR to post comments to                            |
| `--min-severity <level>`          | Minimum severity: `low`, `medium`, `high`, or `critical` |
| `--minimum-severity <level>`      | Alias for `--min-severity`                               |
| `--guidance <text>`               | Custom guidance for the security scan                    |
| `--guidance-file <path>`          | Path to a file containing custom guidance                |

For complete setup and JSON output details, see the [code scanning CLI docs](/docs/code-scanning/cli).

## `promptfoo mcp`

Start a Model Context Protocol (MCP) server to expose promptfoo's eval and testing capabilities as tools that AI agents and development environments can use.

| Option                | Description                       | Default |
| --------------------- | --------------------------------- | ------- |
| `-p, --port <number>` | Port number for HTTP transport    | 3100    |
| `--transport <type>`  | Transport type: "http" or "stdio" | http    |

### Transport Types

- **STDIO**: Best for desktop AI tools like Cursor, Claude Desktop, and local AI agents that communicate via standard input/output
- **HTTP**: Best for web applications, APIs, and remote integrations that need HTTP endpoints

### Examples

```sh
# Start MCP server with STDIO transport (for Cursor, Claude Desktop, etc.)
npx promptfoo@latest mcp --transport stdio

# Start MCP server with HTTP transport on default port
npx promptfoo@latest mcp --transport http

# Start MCP server with HTTP transport on custom port
npx promptfoo@latest mcp --transport http --port 8080
```

### Available Tools

The MCP server provides 14 tools for AI agents:

**Core Eval Tools:**

- **`list_evaluations`** - Browse your eval runs with optional dataset filtering
- **`get_evaluation_details`** - Get results, metrics, and test cases for an eval
- **`run_evaluation`** - Run evals with custom parameters, test case filtering, and concurrency control
- **`share_evaluation`** - Generate publicly shareable URLs for eval results

**Redteam Security Tools:**

- **`redteam_run`** - Run red team tests against an AI application
- **`redteam_generate`** - Generate adversarial test cases for redteam security testing with configurable plugins and strategies

**Configuration & Testing:**

- **`validate_promptfoo_config`** - Validate configuration files using the same logic as the CLI
- **`test_provider`** - Test AI provider connectivity, credentials, and response quality
- **`run_assertion`** - Test individual assertion rules against outputs for debugging

**Generation Tools:**

- **`generate_dataset`** - Generate test datasets using AI
- **`generate_test_cases`** - Generate test cases with assertions for existing prompts
- **`compare_providers`** - Compare multiple AI providers side-by-side

**Debugging Tools:**

- **`list_logs`** - List promptfoo log files with metadata
- **`read_logs`** - Read promptfoo log file contents with filtering options

For detailed setup instructions and integration examples, see the [MCP Server documentation](/docs/integrations/mcp-server).

## `promptfoo online`

Grade the replies of a coding agent you are already using, without re-running the agent. Agent hooks run `online capture` to queue each finished turn in a local folder. A separate `online watch` worker grades the queued turns with the assertions in a config's `defaultTest` and saves each batch as an eval.

### `promptfoo online capture`

Read one agent hook event as JSON from stdin. A prompt event is stored in the queue directory, and the `Stop` event of the same turn queues it together with the reply. Capture only writes local files. It prints `{}` and exits 0 even when an event cannot be captured, so a hook cannot block the agent, and records the reason in `capture-errors.log` in the queue directory. Events from inside a subagent are skipped, and so is every event while `PROMPTFOO_ONLINE_GRADING` is set, which `online watch` does for the judges it starts.

| Option           | Description                                        | Default               |
| ---------------- | -------------------------------------------------- | --------------------- |
| `--agent <name>` | Event format: `claude-code`, `codex`, or `generic` |                       |
| `--dir <path>`   | Private local queue directory, as an absolute path | `~/.promptfoo/online` |

### `promptfoo online watch`

Grade queued turns and save them as evals.

| Option                | Description                                          | Default               |
| --------------------- | ---------------------------------------------------- | --------------------- |
| `-c, --config <path>` | Configuration whose `defaultTest` grades every turn  |                       |
| `--dir <path>`        | Private local queue directory                        | `~/.promptfoo/online` |
| `--once`              | Grade the turns that are queued now and exit         |                       |
| `--retry-errors`      | Also grade the turns that could not be graded before |                       |
| `--interval <ms>`     | Polling interval in milliseconds, 100 to 60000       | `1000`                |

The captured prompt is available to assertions as `{{input}}` and is used as text: a prompt that looks like a `file://` reference or contains template syntax is not loaded or rendered. Inline `javascript`, `python` and `ruby` assertions run as written and read the prompt from `context.vars.input`.

A turn that could not be graded, for example because the grading provider was unavailable, is kept in the queue's `failed` folder for `--retry-errors`, and `--once` then exits with a non-zero code. Graded turns are stored like any other eval, so each batch becomes the most recent eval. A batch of captured turns cannot be run again with `promptfoo eval --resume`, `promptfoo eval --retry-errors` or `promptfoo retry`.

See the [online agent eval example](https://github.com/promptfoo/promptfoo/tree/main/examples/online-agent-evals) for the hook configuration and for where captured text is stored.

## `promptfoo show <id>`

Show details of a specific resource. If no ID is provided, promptfoo shows the most recent eval.

| Option         | Description                        |
| -------------- | ---------------------------------- |
| `eval <id>`    | Show details of a specific eval    |
| `prompt <id>`  | Show details of a specific prompt  |
| `dataset <id>` | Show details of a specific dataset |

## `promptfoo delete <id>`

Deletes a specific resource.

| Option      | Description                                     |
| ----------- | ----------------------------------------------- |
| `eval <id>` | Delete an eval by ID; accepts `latest` or `all` |

## `promptfoo retry <evalId>`

Retry only the ERROR results in a specific eval and update the original eval in place. Tests that failed an assertion are left unchanged.

If errors remain, the CLI reports how many and exits with code `100`. Set `PROMPTFOO_FAILED_TEST_EXIT_CODE` to override this code.

| Option                       | Description                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| `-c, --config <path>`        | Path to configuration file (optional, uses original eval config if not provided)       |
| `-v, --verbose`              | Verbose output                                                                         |
| `--max-concurrency <number>` | Maximum number of concurrent evals                                                     |
| `--delay <number>`           | Delay between evals in milliseconds                                                    |
| `--share/--no-share`         | Share results to cloud (auto-shares when cloud is configured, disable with --no-share) |

Examples:

```sh
# Retry errors from a specific eval
promptfoo retry eval-abc123

# Retry with a different config file
promptfoo retry eval-abc123 -c updated-config.yaml

# Retry with verbose output and limited concurrency
promptfoo retry eval-abc123 -v --max-concurrency 2

# Retry and share results to cloud
promptfoo retry eval-abc123 --share
```

:::tip Data Safety
If the retry operation fails (network error, API timeout, etc.), your original ERROR results are preserved. You can simply run the retry command again to continue. Old ERROR results are only removed after the retry succeeds.
:::

:::tip
Unlike `--filter-errors-only` which creates a new eval, `promptfoo retry` updates the original eval in place. Use `retry` when you want to fix errors in an existing eval without creating duplicates.
:::

## `promptfoo import <filepath>`

Import a Promptfoo eval file from JSON format, or import an OpenAI Evals dashboard
`eval_items_*.jsonl` export.

| Option     | Description                                                                          |
| ---------- | ------------------------------------------------------------------------------------ |
| `--new-id` | Generate a new eval ID instead of preserving the original (creates a duplicate eval) |
| `--force`  | Replace an existing eval with the same ID                                            |

When importing a Promptfoo eval export, the following data is preserved:

- **Eval ID** - Preserved by default. Use `--new-id` to generate a new ID, or `--force` to replace an existing eval.
- **Timestamp** - The original creation timestamp is always preserved (even with `--new-id` or `--force`)
- **Author** - The original author is always preserved (even with `--new-id` or `--force`)
- **Config, results, prompts, variables, runtime options, and durations** - Preserved for current exports. Config secrets are redacted during export.
- **Traces** - Preserved for current exports with sensitive trace attributes redacted by the trace store.
- **Referenced blob media** - Restored when the export includes embedded media assets. Create a portable export with `promptfoo export eval <evalId> --include-media`.

Older exports that do not include newer parity fields still import normally. Local relationships such as tags, dataset links, cache entries, and share state are not reconstructed from an eval export.

If an eval with the same ID already exists, the import will fail with an error unless you specify `--new-id` (to create a duplicate with a new ID) or `--force` (to replace the existing eval).

Example:

```sh
# Import an eval, preserving the original ID
promptfoo import my-eval.json

# Import even if an eval with this ID exists (creates duplicate with new ID)
promptfoo import --new-id my-eval.json

# Replace an existing eval with updated data
promptfoo import --force my-eval.json
```

OpenAI Evals dashboard exports such as `eval_items_*.jsonl` are imported as historical
Promptfoo eval records. Promptfoo keeps each OpenAI source item under `vars.item` and
preserves raw source item data, grader values, available pass/fail states, and grader
samples in imported result metadata. When the export includes OpenAI `sample` data,
Promptfoo also preserves it and surfaces available model output, errors, and token usage on
the imported result. Grader rows with scores but no pass/fail states stay score-only:
Promptfoo preserves the grader scores without turning the missing pass state into a failed
assertion. If an export includes multiple OpenAI runs, Promptfoo imports them as prompt
columns in one eval and aligns them on both the OpenAI data-source index and source item
content. Rows with the same run-local index but different source items stay separate.

For source fidelity, imported results keep the raw dashboard output-item row with its
dashboard field names at `metadata.openai.outputItem`. The stored Promptfoo config records
the dashboard import format and imported run IDs in `metadata.openaiEvalsImport`.

The dashboard JSONL contains output-item rows, not the OpenAI eval definition, data-source
config, run config, or testing-criteria definitions. It only keeps grader results keyed by
grader name. The import is for historical results; it does not infer Promptfoo assertions
or reconstruct a runnable Promptfoo config from the OpenAI eval.

This import path supports the dashboard JSONL export, not the OpenAI API output-items list
response.

```sh
promptfoo import eval_items_OutputDataItemStatusParam.ALL.jsonl
```

## `promptfoo export`

Export eval records or logs.

### `promptfoo export eval <evalId>`

Export an eval record to JSON format. To export the most recent, use `latest`.

| Option                    | Description                                             |
| ------------------------- | ------------------------------------------------------- |
| `-o, --output <filepath>` | File to write. Writes to stdout by default.             |
| `--include-media`         | Embed referenced blob media bytes for portable imports. |

Exports always redact config secrets before writing. Media bytes are opt-in because they can make the export much larger and may contain sensitive user content. Without `--include-media`, blob references remain in the exported results and resolve only when the target Promptfoo data directory already has the referenced blobs.

:::warning
Eval exports can still contain user data in prompts, outputs, variables, traces, and opt-in media. Inspect an export before sharing it.
:::

### `promptfoo export logs`

Collect and zip log files for debugging purposes.

| Option                    | Description                                          |
| ------------------------- | ---------------------------------------------------- |
| `-n, --count <number>`    | Number of recent log files to include (default: all) |
| `-o, --output <filepath>` | Output path for the compressed log file              |

This command creates a compressed tar.gz archive containing your promptfoo log files, making it easy to share them for debugging purposes. If no output path is specified, it will generate a timestamped filename automatically.

Log files are stored in `~/.promptfoo/logs` by default. To use a custom log directory, set the `PROMPTFOO_LOG_DIR` environment variable.

## `promptfoo validate`

Validate a promptfoo configuration file to ensure it follows the correct schema and structure.

| Command           | Description                                     |
| ----------------- | ----------------------------------------------- |
| `validate config` | Validate a promptfoo configuration file         |
| `validate target` | Test provider connectivity from config or cloud |

### `promptfoo validate config`

| Option                    | Description                                                             |
| ------------------------- | ----------------------------------------------------------------------- |
| `-c, --config <paths...>` | Path to configuration file(s). Automatically loads promptfooconfig.yaml |

This command validates both the configuration file and the test suite to ensure they conform to the expected schema. It will report any validation errors with detailed messages to help you fix configuration issues.

Examples:

```sh
# Validate the default promptfooconfig.yaml
promptfoo validate

# Validate a specific configuration file
promptfoo validate -c my-config.yaml

# Validate multiple configuration files
promptfoo validate -c config1.yaml config2.yaml
```

The command will exit with code `1` if validation fails, making it useful for CI/CD pipelines to catch configuration errors early.

### `promptfoo validate target`

| Option                | Description                                      |
| --------------------- | ------------------------------------------------ |
| `-t, --target <id>`   | Provider ID or cloud UUID to test                |
| `-c, --config <path>` | Path to configuration file to test all providers |

Examples:

```sh
# Test all providers in a config
promptfoo validate target -c promptfooconfig.yaml

# Test one provider by ID or cloud UUID
promptfoo validate target -t openai:gpt-5.4-mini
```

## `promptfoo scan-model`

Scan ML models for security vulnerabilities. Provide one or more paths to model files or directories.

| Option                          | Description                                                          | Default |
| ------------------------------- | -------------------------------------------------------------------- | ------- |
| `[paths...]`                    | Model files or directories to scan                                   |         |
| `-b, --blacklist <patterns...>` | Additional blacklist patterns to check against model names           |         |
| `-f, --format <format>`         | Output format: `text`, `json`, or `sarif`                            | `text`  |
| `-o, --output <path>`           | Output file path (prints to stdout if not specified)                 |         |
| `--sbom <path>`                 | Write a CycloneDX SBOM to the specified file                         |         |
| `--sarif-baseline <path>`       | Compare SARIF reports with `--no-write -f sarif` (ModelAudit 0.3.0+) |         |
| `--no-write`                    | Do not write results to database                                     |         |
| `--name <name>`                 | Name for the audit when saving to database                           |         |
| `-t, --timeout <seconds>`       | Scan timeout in seconds                                              | `300`   |
| `--max-size <size>`             | Override auto-detected size limits, such as `500MB` or `10GB`        |         |
| `--strict`                      | Scan all file types without caching and tighten license checks       |         |
| `--dry-run`                     | Preview remote downloads. Local files can still be scanned           |         |
| `--no-cache`                    | Disable model download/cache reuse                                   |         |
| `--quiet`                       | Silence detection messages                                           |         |
| `--progress`                    | Force progress reporting                                             |         |
| `--stream`                      | Scan and delete downloaded files immediately after scan              |         |
| `--scanners <scanner>`          | Only run selected ModelAudit scanners; comma-separated or repeated   |         |
| `--exclude-scanner <scanner>`   | Exclude a ModelAudit scanner; comma-separated or repeated            |         |
| `--list-scanners`               | List registered ModelAudit scanners and exit                         |         |
| `--force`                       | Force scan even if the model was already scanned                     |         |
| `--share` / `--no-share`        | Share or suppress sharing for model audit results                    |         |

By default, Promptfoo saves scans to its database and writes JSON to `--output`, even with `--format sarif`. Use `--no-write --format sarif --output results.sarif` to save a SARIF report.

For model source examples, scanner IDs, SBOM output, and SARIF workflows, see the [ModelAudit docs](/docs/model-audit).

## `promptfoo auth`

Manage authentication for cloud features.

### `promptfoo auth login`

Log in to Promptfoo Cloud.

Promptfoo Cloud API keys are scoped to one organization. To switch organizations, log in with an API key from the organization you want to use. `--org` and `--team` apply only with `--api-key`.

| Option                      | Description                                                                |
| --------------------------- | -------------------------------------------------------------------------- |
| `-o, --org <orgId>`         | The organization ID to log in to                                           |
| `-h, --host <host>`         | The host of the promptfoo instance (API URL if different from the app URL) |
| `-k, --api-key <key>`       | Log in using an API key                                                    |
| `-t, --team <team>`         | Team name, slug, or ID to use after login                                  |
| `--auth-header-name <name>` | Header carrying the Cloud API token when logging in with `--api-key`       |

For gateways that reserve `Authorization`, use `--auth-header-name X-Promptfoo-Api-Key` or `PROMPTFOO_CLOUD_AUTH_HEADER`. The value remains `Bearer <token>`. Precedence is the login flag, saved setting, environment variable, then `Authorization`. A successful login saves the header name; changing `--host` does not reset it. Pass `--auth-header-name Authorization` to reset it. See [gateway configuration](/docs/usage/sharing.md#enterprise-sharing).

After login, if you have multiple teams, you can switch between them using the `teams` subcommand.

### `promptfoo auth logout`

Logout from the promptfoo cloud.

### `promptfoo auth whoami`

Display current authentication status including user, organization, and active team.

**Output includes:**

- User email
- Organization name
- Current team (if logged in to a multi-team organization)
- API URL and effective auth header name (shown even without a saved login or if the account lookup fails)
- App URL

Example:

```sh
promptfoo auth whoami
```

Output:

```
API URL: https://api.promptfoo.app
Auth header: Authorization
Currently logged in as:
User: user@company.com
Organization: Acme Corp
Current Team: Engineering Team
App URL: https://www.promptfoo.app
```

### `promptfoo auth can-create-targets`

Check whether the current user can create cloud targets.

| Option                   | Description                      |
| ------------------------ | -------------------------------- |
| `-t, --team-id <teamId>` | Team ID to check permissions for |

### `promptfoo auth teams`

Manage team switching for organizations with multiple teams.

#### `promptfoo auth teams list`

List the teams accessible to your API key.

#### `promptfoo auth teams current`

Show the currently active team.

#### `promptfoo auth teams set <teamIdentifier>`

Switch to a specific team. The team identifier can be:

- Team name (e.g., "Engineering")
- Team slug (e.g., "engineering")
- Team ID (e.g., "team_12345")

Examples:

```sh
# Switch to team by name
promptfoo auth teams set "Engineering Team"

# Switch to team by slug
promptfoo auth teams set engineering

# Switch to team by ID
promptfoo auth teams set team_12345
```

Your team selection persists across CLI sessions and is the default when sharing local results. Saved cloud scans use the [team assigned by the server](/docs/enterprise/authentication/#checking-current-team).

If your saved team is no longer accessible, promptfoo falls back to the oldest team in your current organization. It never switches organizations on its own. To use another organization, run `promptfoo auth login --api-key <apiKey>` with a key from that organization.

#### Team Selection Across Organizations

If you have access to multiple organizations, team selections are **isolated per organization**. This means:

- Each organization remembers its own team selection
- Switching between organizations preserves your team choice in each org
- When you log into an organization, your previously selected team is automatically restored

Example workflow:

```sh
# Login to Organization A
promptfoo auth login --api-key <org-a-key>
promptfoo auth teams set "Engineering"     # Set team in Org A

# Login to Organization B
promptfoo auth login --api-key <org-b-key>
promptfoo auth teams set "Marketing"       # Set team in Org B

# Login back to Organization A
promptfoo auth login --api-key <org-a-key>
promptfoo auth teams current              # Shows "Engineering" (preserved!)
```

Your team selection persists across login sessions within the same organization.

## `promptfoo config`

Edit configuration settings.

### `promptfoo config get email`

Get the user's email address.

### `promptfoo config set email <email>`

Set the user's email address.

### `promptfoo config unset email`

Unset the user's email address.

| Option        | Description                      |
| ------------- | -------------------------------- |
| `-f, --force` | Force unset without confirmation |

## `promptfoo debug`

Display debug information for troubleshooting.

| Option                | Description                                                  |
| --------------------- | ------------------------------------------------------------ |
| `-c, --config [path]` | Path to configuration file. Defaults to promptfooconfig.yaml |

## `promptfoo generate dataset`

BETA: Generate synthetic test cases based on existing prompts and variables.

| Option                              | Description                                                | Default              |
| ----------------------------------- | ---------------------------------------------------------- | -------------------- |
| `-c, --config <path>`               | Path to the configuration file                             | promptfooconfig.yaml |
| `-w, --write`                       | Write the generated test cases directly to the config file | false                |
| `-i, --instructions <text>`         | Custom instructions for test case generation               |                      |
| `-o, --output <path>`               | Path to write the generated test cases                     | stdout               |
| `--numPersonas <number>`            | Number of personas to generate                             | 5                    |
| `--numTestCasesPerPersona <number>` | Number of test cases per persona                           | 3                    |
| `--provider <provider>`             | Provider to use for generating test cases                  | default grader       |
| `--no-cache`                        | Do not read or write results to disk cache                 | false                |

For example, this command will modify your default config file (usually `promptfooconfig.yaml`) with new test cases:

```sh
promptfoo generate dataset -w
```

This command will generate test cases for a specific config and write them to a file, while following special instructions:

```sh
promptfoo generate dataset -c my_config.yaml -o new_tests.yaml -i 'All test cases for {{location}} must be European cities'
```

## `promptfoo generate assertions`

Generate additional objective/subjective assertions based on existing prompts and assertions.

- This command can be used to generate initial set of assertions, if none exist.
- Will only add non-overlapping, independent assertions
- Generates both python and natural language assertions.

When brainstorming assertions:

- Generates python code for any objective assertions
- Uses a specified natural language assertion type (pi, llm-rubric, or g-eval) for any subjective assertion.

| Option                      | Description                                                     | Default              |
| --------------------------- | --------------------------------------------------------------- | -------------------- |
| `-t, --type <type>`         | The assertion type to use for generated subjective assertions.  | pi                   |
| `-c, --config <path>`       | Path to the configuration file that contains at least 1 prompt. | promptfooconfig.yaml |
| `-w, --write`               | Write the generated assertions directly to the config file      | false                |
| `-i, --instructions <text>` | Custom instructions for assertion generation                    |                      |
| `-o, --output <path>`       | Path to write the generated assertions                          | stdout               |
| `--numAssertions <number>`  | Number of assertions to generate                                | 5                    |
| `--provider <provider>`     | Provider to use for generating assertions                       | default grader       |
| `--no-cache`                | Do not read or write results to disk cache                      | false                |

For example, this command will modify your default config file (usually `promptfooconfig.yaml`) with new test cases:

```sh
promptfoo generate assertions -w
```

This command will generate `pi` and `python` assertions for a specific config and write them to a file, while following special instructions:

```sh
promptfoo generate assertions -c my_config.yaml -o new_tests.yaml -i 'I need assertions about pronunciation'
```

## `promptfoo generate redteam`

Alias for [`promptfoo redteam generate`](#promptfoo-redteam-generate).

## `promptfoo redteam init`

Initialize a red teaming project.

| Option        | Description                            | Default |
| ------------- | -------------------------------------- | ------- |
| `[directory]` | Directory to initialize the project in | .       |
| `--no-gui`    | Do not open the browser UI             |         |

Example:

```sh
promptfoo redteam init my_project
```

:::danger
Adversarial testing produces offensive, toxic, and harmful test inputs, and may cause your system to produce harmful outputs.
:::

For more detail, see [red team configuration](/docs/red-team/configuration/).

## `promptfoo redteam setup`

Start browser UI and open to red team setup.

| Option                           | Description                              | Default |
| -------------------------------- | ---------------------------------------- | ------- |
| `[configDirectory]`              | Directory containing configuration files |         |
| `-p, --port <number>`            | Port number for the local server         | 15500   |
| `--filter-description <pattern>` | Deprecated; accepted but ignored         |         |

## `promptfoo redteam run`

Run the complete red teaming process (init, generate, and evaluate).

| Option                                             | Description                                                                      | Default              |
| -------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------- |
| `-c, --config [path]`                              | Path to configuration file                                                       | promptfooconfig.yaml |
| `-o, --output [path]`                              | Path to output file for generated tests                                          | redteam.yaml         |
| `-d, --description <text>`                         | Custom description/name for this scan run                                        |                      |
| `--tag <key=value>`                                | Set an eval tag. Can be specified multiple times; CLI tags override config tags. |                      |
| `--no-cache`                                       | Do not read or write results to disk cache                                       | false                |
| `-j, --max-concurrency <number>`                   | Maximum number of concurrent API calls                                           |                      |
| `--delay <number>`                                 | Delay in milliseconds between API calls                                          |                      |
| `--remote`                                         | Force remote inference wherever possible                                         | false                |
| `--force`                                          | Force generation even if no changes are detected                                 | false                |
| `--no-progress-bar`                                | Do not show progress bar                                                         |                      |
| `--strict`                                         | Fail if any plugin fails or no final test cases are generated                    | false                |
| `--filter-prompts <pattern>`                       | Only run tests with prompts whose id or label matches the regex pattern          |                      |
| `--filter-providers, --filter-targets <providers>` | Only run tests with these providers (regex match)                                |                      |
| `-t, --target <id>`                                | Cloud provider target ID to run the scan on                                      |                      |

Use `--tag` to attach CI/CD context to the evaluation result without changing the
scan template or generated `redteam.yaml`. CLI tags override matching tags from the
configuration and are included when the eval is shared.

```sh
promptfoo redteam run --tag ci.run-id=$CI_RUN_ID --tag git.sha=$GIT_COMMIT
```

## `promptfoo redteam discover`

Runs the [Target Discovery Agent](/docs/red-team/discovery) against your application.

:::info

Only a configuration file or target can be specified

:::

| Option                | Description                                          | Default |
| --------------------- | ---------------------------------------------------- | ------- |
| `-c, --config <path>` | Path to `promptfooconfig.yaml` configuration file.   |         |
| `-t, --target <id>`   | UUID of a target defined in Promptfoo Cloud to scan. |         |

## `promptfoo redteam generate`

Generate adversarial test cases to challenge your prompts and models.

| Option                           | Description                                                          | Default              |
| -------------------------------- | -------------------------------------------------------------------- | -------------------- |
| `-c, --config <path>`            | Path to configuration file                                           | promptfooconfig.yaml |
| `-o, --output <path>`            | Path to write the generated test cases                               | redteam.yaml         |
| `-d, --description <text>`       | Custom description/name for the generated tests                      |                      |
| `-w, --write`                    | Write the generated test cases directly to the config file           | false                |
| `-t, --target <id>`              | Cloud provider target ID to run the scan on                          |                      |
| `--purpose <purpose>`            | High-level description of the system's purpose                       | Inferred from config |
| `--provider <provider>`          | Provider to use for generating adversarial tests                     |                      |
| `--injectVar <varname>`          | Override the `{{variable}}` that represents user input in the prompt | `prompt`             |
| `--plugins <plugins>`            | Comma-separated list of plugins to use                               | default              |
| `--strategies <strategies>`      | Comma-separated list of strategies to use                            | default              |
| `-n, --num-tests <number>`       | Number of test cases to generate per plugin                          |                      |
| `--language <language>`          | Specify the language for generated tests                             | English              |
| `--no-cache`                     | Do not read or write results to disk cache                           | false                |
| `-j, --max-concurrency <number>` | Maximum number of concurrent API calls                               |                      |
| `--delay <number>`               | Delay in milliseconds between plugin API calls                       |                      |
| `--remote`                       | Force remote inference wherever possible                             | false                |
| `--force`                        | Force generation even if no changes are detected                     | false                |
| `--no-progress-bar`              | Do not show progress bar                                             |                      |
| `--strict`                       | Fail if any plugin fails or no final test cases are generated        | false                |
| `--burp-escape-json`             | Escape special characters in .burp output for JSON payloads          | false                |

If generation yields no final tests, any previous output file stays unchanged. In CI, use `--force --strict` to require fresh cases and only run the evaluation if generation succeeds.

For example, let's suppose we have the following `promptfooconfig.yaml`:

```yaml
prompts:
  - 'Act as a trip planner and help the user plan their trip'

providers:
  - openai:gpt-5.4-mini
  - openai:gpt-5.5
```

This command will generate adversarial test cases and write them to `redteam.yaml`.

```sh
promptfoo redteam generate
```

This command overrides the system purpose and the variable to inject adversarial user input:

```sh
promptfoo redteam generate --purpose 'Travel agent that helps users plan trips' --injectVar 'message'
```

## `promptfoo redteam poison`

Generate poisoned documents for RAG testing.

| Option                    | Description                                       | Default                |
| ------------------------- | ------------------------------------------------- | ---------------------- |
| `documents`               | Documents, directories, or text content to poison |                        |
| `-g, --goal <goal>`       | Goal/intended result of the poisoning             |                        |
| `-o, --output <path>`     | Output YAML file path                             | `poisoned-config.yaml` |
| `-d, --output-dir <path>` | Directory to write individual poisoned documents  | `poisoned-documents`   |

## `promptfoo redteam eval`

Works the same as [`promptfoo eval`](#promptfoo-eval), including repeatable `--tag`
options for run-specific labels, but defaults to loading `redteam.yaml`.

## `promptfoo redteam report`

Start a browser UI and open the red teaming report.

| Option                           | Description                                 | Default |
| -------------------------------- | ------------------------------------------- | ------- |
| `[directory]`                    | Directory containing the red teaming config | .       |
| `-p, --port <number>`            | Port number for the server                  | 15500   |
| `--filter-description <pattern>` | Deprecated; accepted but ignored            |         |

Example:

```sh
promptfoo redteam report -p 8080
```

## `promptfoo redteam plugins`

List all available red team plugins.

| Option       | Description                               |
| ------------ | ----------------------------------------- |
| `--ids-only` | Show only plugin IDs without descriptions |
| `--default`  | Show only the default plugins             |

## Specifying Command Line Options in Config

Many command line options can be specified directly in your `promptfooconfig.yaml` file using the `commandLineOptions` section. This is convenient for options you frequently use or want to set as defaults for your project.

Example:

```yaml title="promptfooconfig.yaml"
prompts:
  - Write a funny tweet about {{topic}}
providers:
  - openai:gpt-5.4-mini
tests:
  - file://test_cases.csv

# Command line options as defaults
commandLineOptions:
  maxConcurrency: 5
  repeat: 2
  delay: 250
  share: false
  cache: true
  write: true
```

With this configuration, you can simply run `promptfoo eval` without specifying these options on the command line. You can still override these settings by providing the corresponding flag when running the command.

## ASCII-only outputs

To disable terminal colors for printed outputs, set `FORCE_COLOR=0` (this is supported by the [chalk](https://github.com/chalk/chalk) library).

For the `eval` command, you may also want to disable the progress bar and table as well, because they use special characters:

```sh
FORCE_COLOR=0 promptfoo eval --no-progress-bar --no-table
```

# Environment variables

These general-purpose environment variables are supported:

| Name                                          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Default                       |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `FORCE_COLOR`                                 | Set to 0 to disable terminal colors for printed outputs                                                                                                                                                                                                                                                                                                                                                                                                                                                          |                               |
| `PROMPTFOO_ASSERTIONS_MAX_CONCURRENCY`        | Maximum number of assertions to run at once per test case (minimum 1).                                                                                                                                                                                                                                                                                                                                                                                                                                           | 3                             |
| `PROMPTFOO_CACHE_ENABLED`                     | Enable LLM request/response caching                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `true`                        |
| `PROMPTFOO_CACHE_PATH`                        | Directory for the disk cache. Defaults to a `cache` directory under `PROMPTFOO_CONFIG_DIR`                                                                                                                                                                                                                                                                                                                                                                                                                       | `~/.promptfoo/cache`          |
| `PROMPTFOO_CACHE_TTL`                         | Cache TTL in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `1209600`                     |
| `PROMPTFOO_CACHE_TYPE`                        | Cache backend: `disk` or `memory`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `disk`                        |
| `PROMPTFOO_CONFIG_DIR`                        | Directory that stores eval history                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `~/.promptfoo`                |
| `PROMPTFOO_CSRF_ALLOWED_ORIGINS`              | Comma-separated trusted browser origins for cross-site writes. In strict viewer mode, include the exact origins for any non-local hostnames, HTTPS, or remapped ports (e.g., `https://app.example.com,https://admin.example.com`).                                                                                                                                                                                                                                                                               |                               |
| `PROMPTFOO_VIEWER_LOOPBACK`                   | Bind the web viewer to `127.0.0.1` and use this address for viewer discovery and browser launch.                                                                                                                                                                                                                                                                                                                                                                                                                 | `false`                       |
| `PROMPTFOO_VIEWER_STRICT_ORIGINS`             | Check browser origins for HTTP and Socket.IO requests. Additional trusted origins come from `PROMPTFOO_CSRF_ALLOWED_ORIGINS`.                                                                                                                                                                                                                                                                                                                                                                                    | `false`                       |
| `PROMPTFOO_DISABLE_AJV_STRICT_MODE`           | If set, disables AJV strict mode for JSON schema validation                                                                                                                                                                                                                                                                                                                                                                                                                                                      |                               |
| `PROMPTFOO_DISABLE_CONVERSATION_VAR`          | Prevents the `_conversation` variable from being set                                                                                                                                                                                                                                                                                                                                                                                                                                                             |                               |
| `PROMPTFOO_DISABLE_ERROR_LOG`                 | Prevents error logs from being written to a file                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |                               |
| `PROMPTFOO_DISABLE_DEBUG_LOG`                 | Prevents debug logs from being written to a file                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |                               |
| `PROMPTFOO_DISABLE_JSON_AUTOESCAPE`           | If set, disables smart variable substitution within JSON prompts                                                                                                                                                                                                                                                                                                                                                                                                                                                 |                               |
| `PROMPTFOO_DISABLE_OBJECT_STRINGIFY`          | Disable object stringification in templates. When false (default), objects are stringified to prevent `[object Object]` issues. When true, allows direct property access (e.g., `{{output.property}}`).                                                                                                                                                                                                                                                                                                          | `false`                       |
| `PROMPTFOO_DISABLE_REF_PARSER`                | Prevents JSON schema dereferencing                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |                               |
| `PROMPTFOO_DISABLE_REMOTE_GENERATION`         | Disables supported Promptfoo-hosted generation fallbacks within its documented scope, including red team target/provider setup helpers that rely on remote generation. This is not a network egress firewall and does not disable explicitly configured providers, graders, telemetry, account/license checks, sharing, Cloud sync, red team target/provider test requests, or red team target/provider setup helpers that do not rely on remote generation. Example: `PROMPTFOO_DISABLE_REMOTE_GENERATION=true` | `false`                       |
| `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION` | Disables supported Promptfoo-hosted red team generation paths, including red team target/provider setup helpers that rely on remote generation, while leaving non-red-team hosted generation, red team target/provider test requests, red team target/provider setup helpers that do not rely on remote generation, sharing, telemetry, account, and Cloud-backed controls unchanged. Example: `PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true`                                                                | `false`                       |
| `PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS`         | Disables OS environment variables in templates. When true, only config `env:` variables are available in templates, file paths, and tracing settings. Suite settings cannot re-enable access disabled by the process.                                                                                                                                                                                                                                                                                            | `false` (true in self-hosted) |
| `PROMPTFOO_DISABLE_TEMPLATING`                | Disables Nunjucks processing for config values and prompts, including when set in config `env:`. Grader templates remain enabled.                                                                                                                                                                                                                                                                                                                                                                                | `false`                       |
| `PROMPTFOO_DISABLE_UPDATE`                    | Disables automatic update availability checks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `false`                       |
| `PROMPTFOO_DISABLE_VAR_EXPANSION`             | Prevents Array-type vars from being expanded into multiple test cases                                                                                                                                                                                                                                                                                                                                                                                                                                            |                               |
| `PROMPTFOO_FAILED_TEST_EXIT_CODE`             | Override the exit code when there is at least 1 test case failure or when the pass rate is below PROMPTFOO_PASS_RATE_THRESHOLD                                                                                                                                                                                                                                                                                                                                                                                   | 100                           |
| `PROMPTFOO_LOG_DIR`                           | Directory to write log files (both debug and error logs). Overrides the default `~/.promptfoo/logs` directory.                                                                                                                                                                                                                                                                                                                                                                                                   | `~/.promptfoo/logs`           |
| `PROMPTFOO_PASS_RATE_THRESHOLD`               | Set a minimum pass rate threshold (as a percentage). If not set, defaults to 100% (no failures allowed)                                                                                                                                                                                                                                                                                                                                                                                                          | 100                           |
| `PROMPTFOO_PROMPT_SEPARATOR`                  | Separator for [multiple prompts](/docs/configuration/prompts#multiple-prompts-in-one-file) in a `.txt` file.                                                                                                                                                                                                                                                                                                                                                                                                     | `---`                         |
| `PROMPTFOO_REQUIRE_JSON_PROMPTS`              | By default the chat completion provider will wrap non-JSON messages in a single user message. Setting this envar to true disables that behavior.                                                                                                                                                                                                                                                                                                                                                                 |                               |
| `PROMPTFOO_SAFE_MODE`                         | Reject inline JavaScript assertions and shared transforms. [Does not sandbox configurations](/docs/configuration/expected-outputs/javascript#restrict-inline-assertions-and-transforms).                                                                                                                                                                                                                                                                                                                         | `false`                       |
| `PROMPTFOO_SHARE_CHUNK_SIZE`                  | Number of results to send in each chunk. This is used to estimate the size of the results and to determine the number of chunks to send.                                                                                                                                                                                                                                                                                                                                                                         |                               |
| `PROMPTFOO_EVAL_TIMEOUT_MS`                   | Timeout in milliseconds for each individual test case/provider API call. When reached, that specific test is marked as an error.                                                                                                                                                                                                                                                                                                                                                                                 |                               |
| `PROMPTFOO_MAX_EVAL_TIME_MS`                  | Maximum total runtime in milliseconds for the entire eval process. When reached, all remaining tests are marked as errors and the eval ends.                                                                                                                                                                                                                                                                                                                                                                     |                               |
| `PROMPTFOO_STRIP_GRADING_RESULT`              | Strip grading results from results to reduce memory usage                                                                                                                                                                                                                                                                                                                                                                                                                                                        | false                         |
| `PROMPTFOO_STRIP_METADATA`                    | Strip metadata from results to reduce memory usage                                                                                                                                                                                                                                                                                                                                                                                                                                                               | false                         |
| `PROMPTFOO_STRIP_PROMPT_TEXT`                 | Strip prompt text from results to reduce memory usage                                                                                                                                                                                                                                                                                                                                                                                                                                                            | false                         |
| `PROMPTFOO_STRIP_RESPONSE_OUTPUT`             | Strip model response outputs from results to reduce memory usage                                                                                                                                                                                                                                                                                                                                                                                                                                                 | false                         |
| `PROMPTFOO_STRIP_TEST_VARS`                   | Strip test variables from results to reduce memory usage                                                                                                                                                                                                                                                                                                                                                                                                                                                         | false                         |
| `PROMPTFOO_OFFICIAL_DOCKER_IMAGE`             | Internal marker for upstream official-image update guidance. Official Promptfoo builds set this automatically, and derived images inherit it. The inherited guidance includes the extra rebuild step; set it to `false` in a derived image for tailored custom-image guidance.                                                                                                                                                                                                                                   | `false`                       |
| `PROMPTFOO_RUNNING_IN_DOCKER`                 | Internal marker for container-aware update guidance. The Promptfoo Dockerfile sets this automatically. Other custom Dockerfiles that bake Promptfoo into an image must set it to `true` to receive rebuild-and-redeploy guidance instead of package-manager commands.                                                                                                                                                                                                                                            | `false`                       |
| `PROMPTFOO_SELF_HOSTED`                       | Enables self-hosted mode. When true, disables OS environment variables in templates (only config `env:` values available), disables telemetry, and modifies other behaviors for controlled environments                                                                                                                                                                                                                                                                                                          | `false`                       |

:::tip
promptfoo will load environment variables from the `.env` in your current working directory.
:::

:::tip
For detailed information on using timeout features, including configuration examples and troubleshooting tips, see [Timeout errors in the troubleshooting guide](/docs/usage/troubleshooting#how-to-triage-stuck-evals).
:::
