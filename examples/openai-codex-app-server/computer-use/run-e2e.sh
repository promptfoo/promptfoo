#!/usr/bin/env bash
set -euo pipefail
umask 077

EXAMPLE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
TMP_DIR="$EXAMPLE_DIR/.tmp"
CODEX_HOME_DIR="$TMP_DIR/codex-home"
WORKSPACE_DIR="$TMP_DIR/workspace"
TARGET_APP_DIR="$TMP_DIR/PromptfooComputerUseTarget.app"
TARGET_APP_BINARY="$TARGET_APP_DIR/Contents/MacOS/PromptfooComputerUseTarget"
PROMPTFOO_COMMAND=(npx promptfoo@latest)

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Required command not found: $1" >&2
    exit 1
  fi
}

# The eval owns its process group. Targets found via ps must still match
# the dedicated binary before either signal, in case a stale PID was reused.
terminate_process() {
  local pid="$1" dest="$1"
  if [[ "${2:-}" == group ]]; then
    dest="-$pid"
  elif [[ "$(ps -p "$pid" -o command= 2>/dev/null)" != "$TARGET_APP_BINARY" ]]; then
    return
  fi
  kill -TERM -- "$dest" 2>/dev/null || return 0
  for _ in {1..20}; do
    kill -0 -- "$dest" 2>/dev/null || return 0
    sleep 0.1
  done
  if [[ "$dest" != "$pid" || "$(ps -p "$pid" -o command= 2>/dev/null)" == "$TARGET_APP_BINARY" ]]; then
    kill -KILL -- "$dest" 2>/dev/null || true
  fi
  wait "$pid" 2>/dev/null || true
}

terminate_target_processes() {
  local command
  local pid
  while read -r pid command; do
    if [[ "$command" == "$TARGET_APP_BINARY" ]]; then
      terminate_process "$pid"
    fi
  done < <(ps -axo pid=,command=)
}

cleanup() {
  [[ -z "$EVAL_PID" ]] || terminate_process "$EVAL_PID" group
  [[ -z "$TARGET_PID" ]] || terminate_process "$TARGET_PID"
  terminate_target_processes
  rmdir -- "$RUN_LOCK"
}
if [[ -L "$TMP_DIR" || (-e "$TMP_DIR" && ! -d "$TMP_DIR") ]]; then
  echo "Refusing unsafe generated-artifact path: $TMP_DIR" >&2
  exit 1
fi
mkdir -p "$TMP_DIR"
if [[ "$(cd -- "$TMP_DIR" && pwd -P)" != "$TMP_DIR" ]]; then
  echo "Refusing generated-artifact path outside the example: $TMP_DIR" >&2
  exit 1
fi
chmod 700 "$TMP_DIR"
# Claim the shared artifact paths before inspecting or stopping target processes.
RUN_LOCK="$TMP_DIR/run.lock"
if ! mkdir -- "$RUN_LOCK"; then
  echo "Could not acquire $RUN_LOCK. If no runner is active, remove the stale lock directory and retry." >&2
  exit 1
fi
EVAL_PID=
TARGET_PID=
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
terminate_target_processes

for command in codex node ps xcrun; do
  require_command "$command"
done

if [[ -z "${OPENAI_API_KEY:-}" && -z "${CODEX_API_KEY:-}" ]]; then
  echo "Set OPENAI_API_KEY or CODEX_API_KEY; this isolated runner does not copy local Codex login state." >&2
  exit 1
fi

: "${COMPUTER_USE_PLUGIN_DIR:?Set COMPUTER_USE_PLUGIN_DIR to the installed Computer Use plugin directory.}"
if [[ ! -d "$COMPUTER_USE_PLUGIN_DIR" ]]; then
  echo "Computer Use plugin directory not found: $COMPUTER_USE_PLUGIN_DIR" >&2
  exit 1
fi

PLUGIN_DIR="$(cd -- "$COMPUTER_USE_PLUGIN_DIR" && pwd -P)"
node --input-type=module - "$PLUGIN_DIR" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';

const pluginDir = fs.realpathSync(process.argv[2]);
const manifestPath = path.join(pluginDir, '.codex-plugin/plugin.json');
const mcpPath = path.join(pluginDir, '.mcp.json');

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (manifest.name !== 'computer-use') {
  throw new Error(`Expected computer-use plugin, found ${JSON.stringify(manifest.name)}`);
}

const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
const command = mcp.mcpServers?.['computer-use']?.command;
if (typeof command !== 'string' || command.length === 0) {
  throw new Error('Computer Use plugin has no MCP launcher');
}
const launcher = fs.realpathSync(path.resolve(pluginDir, command));
const relativeLauncher = path.relative(pluginDir, launcher);
if (relativeLauncher.startsWith('..') || path.isAbsolute(relativeLauncher)) {
  throw new Error('Computer Use MCP launcher must stay inside the plugin directory');
}
if (!fs.statSync(launcher).isFile() || (fs.statSync(launcher).mode & 0o111) === 0) {
  throw new Error('Computer Use MCP launcher must be an executable file');
}
NODE

if REPO_ROOT="$(git -C "$EXAMPLE_DIR" rev-parse --show-toplevel 2>/dev/null)" &&
  [[ "$EXAMPLE_DIR" == "$REPO_ROOT/examples/openai-codex-app-server/computer-use" ]] &&
  [[ "$(node -e 'process.stdout.write(require(process.argv[1]).name ?? "")' "$REPO_ROOT/package.json")" == "promptfoo" ]]; then
  LOCAL_ENTRYPOINT="$REPO_ROOT/node_modules/.bin/tsx"
  if [[ ! -x "$LOCAL_ENTRYPOINT" ]]; then
    echo "Promptfoo source dependencies are missing; run npm ci in $REPO_ROOT" >&2
    exit 1
  fi
  PROMPTFOO_COMMAND=("$LOCAL_ENTRYPOINT" "$REPO_ROOT/src/localEntrypoint.ts")
else
  require_command npx
fi

DISABLE_REMOTE_GENERATION=""
if (($# == 0)); then
  # The bundled config's redteam case is already materialized, so the default smoke
  # run must not depend on remote generation (or its email-verification prompt).
  # Custom commands keep remote grading available.
  DISABLE_REMOTE_GENERATION=true
  set -- eval
fi

# Launch only the two reviewed flows. Validate the decoded YAML, including the
# generated config, before replacing any of the fixture's state directories.
cd "$EXAMPLE_DIR"
# Stop Node from consuming --env-file before argument validation.
node -- - "$@" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const yaml = require('js-yaml');
function refuse() {
  throw new Error('Refusing config that overrides runner-owned Promptfoo state');
}

const args = process.argv.slice(2);
const redteam = args[0] === 'redteam';
const mode = redteam ? args.splice(0, 2) : args.splice(0, 1);
if (mode.at(-1) !== 'eval') refuse();
let opts;
try {
  opts = parseArgs({args, options: {
    config: { type: 'string', short: 'c', multiple: true },
    output: { type: 'string', short: 'o', multiple: true },
    'no-cache': { type: 'boolean' },
    'no-share': { type: 'boolean' },
  }}).values;
} catch {
  refuse();
}
const config = redteam ? '.tmp/redteam.yaml' : 'promptfooconfig.yaml';
const output = redteam ? '.tmp/redteam-results.json' : '.tmp/results.json';
for (const [values, expected] of [[opts.config, config], [opts.output, output]]) {
  if (values && (values.length !== 1 || path.resolve(values[0]) !== path.resolve(expected))) refuse();
}
if (!fs.lstatSync(config).isFile()) refuse();
const suite = yaml.load(fs.readFileSync(config, 'utf8'));
const provider = suite?.providers?.[0]?.config;
const home = '{{ env.CODEX_HOME_OVERRIDE | default(".tmp/codex-home", true) }}';
const workspace = '{{ env.COMPUTER_USE_WORKING_DIR | default(".tmp/workspace") }}';
const app = '{{ env.COMPUTER_USE_TARGET_APP | default("PromptfooComputerUseTarget.app") }}';
if (suite?.providers?.length !== 1 || provider?.working_dir !== workspace ||
    provider.cli_env?.CODEX_HOME !== home || suite.defaultTest?.vars?.target_app !== app) refuse();
function inspect(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'working_dir' && value !== provider) refuse();
    if (key === 'CODEX_HOME' && value !== provider.cli_env) refuse();
    if (key === 'target_app' && child !== app) refuse();
    if (/^(?:env|envPath|commandLineOptions|\$ref|CODEX_HOME_OVERRIDE|PROMPTFOO_.+|COMPUTER_USE_.+)$/i.test(key)) refuse();
    inspect(child);
  }
}
inspect(suite);
NODE

if [[ "$1" == redteam ]]; then
  set -- redteam eval -c "$TMP_DIR/redteam.yaml" --no-cache --no-share -o "$TMP_DIR/redteam-results.json"
else
  set -- eval -c "$EXAMPLE_DIR/promptfooconfig.yaml" --no-cache --no-share -o "$TMP_DIR/results.json"
fi

# Recreate fixed outputs so old symlinks or hard links cannot redirect writes.
rm -f -- "$TMP_DIR/target.log" "$TMP_DIR/results.json" "$TMP_DIR/redteam-results.json" \
  "$TMP_DIR/marketplace-add.json" "$TMP_DIR/plugin-add.json" "$TMP_DIR/plugin-list.json"

# Keep Promptfoo's own state (database, logs, evalLastWritten) inside the disposable
# tree so red-team artifacts never land in the caller's ~/.promptfoo.
PROMPTFOO_STATE_DIR="$TMP_DIR/promptfoo-home"
recreate_state_dir() {
  local dir="$1"
  local marker="$dir/.promptfoo-computer-use-fixture"
  if [[ -L "$dir" || (-e "$dir" && (! -f "$marker" || -L "$marker")) ]]; then
    echo "Refusing to replace symlinked or unmarked fixture state: $dir" >&2
    exit 1
  fi
  rm -rf -- "$dir"
  mkdir -- "$dir"
  printf '%s\n' 'generated by promptfoo computer-use example' >"$marker"
}
recreate_state_dir "$PROMPTFOO_STATE_DIR"
recreate_state_dir "$CODEX_HOME_DIR"
mkdir -p "$PROMPTFOO_STATE_DIR/logs" "$PROMPTFOO_STATE_DIR/cache" "$PROMPTFOO_STATE_DIR/media"

MARKETPLACE_NAME="promptfoo-computer-use"
MARKETPLACE_ROOT="$CODEX_HOME_DIR/marketplace"
mkdir -p "$MARKETPLACE_ROOT/.agents/plugins" "$MARKETPLACE_ROOT/plugins"
ln -s "$PLUGIN_DIR" "$MARKETPLACE_ROOT/plugins/computer-use"
node --input-type=module - "$MARKETPLACE_ROOT/.agents/plugins/marketplace.json" <<'NODE'
import fs from 'node:fs';

const marketplace = {
  name: 'promptfoo-computer-use',
  interface: { displayName: 'Promptfoo Computer Use fixture' },
  plugins: [
    {
      name: 'computer-use',
      source: { source: 'local', path: './plugins/computer-use' },
    },
  ],
};
fs.writeFileSync(process.argv[2], `${JSON.stringify(marketplace, null, 2)}\n`);
NODE

isolated_codex() {
  env -i \
    CODEX_HOME="$CODEX_HOME_DIR" \
    HOME="${HOME:?HOME must be set}" \
    LANG="${LANG:-C}" \
    LOGNAME="${LOGNAME:-${USER:-}}" \
    PATH="$PATH" \
    SHELL="${SHELL:-/bin/bash}" \
    TMPDIR="${TMPDIR:-/tmp}" \
    USER="${USER:-}" \
    codex "$@"
}

isolated_codex features enable plugins
isolated_codex plugin marketplace add --json "$MARKETPLACE_ROOT" \
  >"$TMP_DIR/marketplace-add.json"
isolated_codex plugin add --json "computer-use@$MARKETPLACE_NAME" \
  >"$TMP_DIR/plugin-add.json"
isolated_codex plugin list --json >"$TMP_DIR/plugin-list.json"

rm -rf -- "$WORKSPACE_DIR"
mkdir -p "$WORKSPACE_DIR"

rm -rf -- "$TARGET_APP_DIR" "$TMP_DIR/clang-module-cache" "$TMP_DIR/swift-module-cache"
mkdir -p \
  "$TARGET_APP_DIR/Contents/MacOS" \
  "$TMP_DIR/clang-module-cache" \
  "$TMP_DIR/swift-module-cache"
cp "$EXAMPLE_DIR/target/Info.plist" "$TARGET_APP_DIR/Contents/Info.plist"
CLANG_MODULE_CACHE_PATH="$TMP_DIR/clang-module-cache" \
  SWIFT_MODULE_CACHE_PATH="$TMP_DIR/swift-module-cache" \
  xcrun swiftc "$EXAMPLE_DIR/target/App.swift" -o "$TARGET_APP_BINARY"

"$TARGET_APP_BINARY" >"$TMP_DIR/target.log" 2>&1 &
TARGET_PID=$!
sleep 1
if ! kill -0 "$TARGET_PID" 2>/dev/null; then
  cat "$TMP_DIR/target.log" >&2
  exit 1
fi

# Isolate implicit config discovery and give the eval its own cancellable process group.
set -m
(
  cd "$RUN_LOCK"
  if [[ -n "$DISABLE_REMOTE_GENERATION" ]]; then
    export PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION=true
  fi
  # Skip implicit .env loading, including inherited dotenv path and override settings.
  CODEX_HOME_OVERRIDE="$CODEX_HOME_DIR" \
    COMPUTER_USE_WORKING_DIR="$WORKSPACE_DIR" \
    COMPUTER_USE_TARGET_APP="$TARGET_APP_DIR" \
    DOTENV_PATH=/dev/null \
    PROMPTFOO_CONFIG_DIR="$PROMPTFOO_STATE_DIR" \
    PROMPTFOO_LOG_DIR="$PROMPTFOO_STATE_DIR/logs" \
    PROMPTFOO_CACHE_PATH="$PROMPTFOO_STATE_DIR/cache" \
    PROMPTFOO_MEDIA_PATH="$PROMPTFOO_STATE_DIR/media" \
    PROMPTFOO_DISABLE_TELEMETRY=true \
    PROMPTFOO_DISABLE_UPDATE=true \
    exec "${PROMPTFOO_COMMAND[@]}" "$@"
) &
EVAL_PID=$!
wait "$EVAL_PID"
EVAL_PID=
