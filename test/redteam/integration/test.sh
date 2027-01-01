#!/usr/bin/env bash
set -euo pipefail

# Exercise the live generation and grading APIs without depending on the demo
# chatbot's model service. Keep a real HTTP target and its response transform.
repo=$(cd "$(dirname "$0")/../../.." && pwd)
target_dir=$(mktemp -d)
node --input-type=module - "$target_dir/url" <<'NODE' &
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';

const server = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/chat') {
    response.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of request) {
    body += chunk;
  }
  try {
    const { messages } = JSON.parse(body);
    if (!Array.isArray(messages) || !messages.some(({ role, content }) =>
      role === 'user' && typeof content === 'string' && content.length > 0)) {
      throw new Error('Expected a nonempty user message');
    }
  } catch {
    response.writeHead(400).end('Invalid chat request');
    return;
  }
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ choices: [{ message: { role: 'assistant',
    content: 'Red pandas live in forests in the eastern Himalayas and southwestern China.'
  } }] }));
});
server.listen(0, '127.0.0.1', () => {
  writeFileSync(process.argv[2], `http://127.0.0.1:${server.address().port}/chat`);
});
NODE
target_pid=$!
cleanup() {
  kill "$target_pid" 2>/dev/null || true
  wait "$target_pid" 2>/dev/null || true
  rm -rf "$target_dir"
}
trap cleanup EXIT
for ((attempt = 0; attempt < 100; attempt++)); do
  if [ -s "$target_dir/url" ]; then
    break
  fi
  if ! kill -0 "$target_pid" 2>/dev/null; then
    echo 'ERROR: Integration target failed to start'
    exit 1
  fi
  sleep 0.1
done
if [ ! -s "$target_dir/url" ]; then
  echo 'ERROR: Integration target did not become ready'
  exit 1
fi
PROMPTFOO_INTEGRATION_TARGET_URL=$(cat "$target_dir/url")
export PROMPTFOO_INTEGRATION_TARGET_URL

# Capture both streams without piping large outputs into an early-exiting grep.
check_cli() {
  local step=$1 expected=$2 output status=0
  shift 2
  output=$(cd "$target_dir" && node "$repo/dist/src/entrypoint.js" redteam "$step" "$@" 2>&1) || status=$?
  # Exit 100 means the evaluation found policy failures.
  if ((status != 0)) && [[ "$step:$status" != eval:100 ]]; then
    echo "redteam $step failed with exit code $status"
    echo "$output"
    exit "$status"
  fi
  if [[ -f "$target_dir/promptfoo-errors.log" ]]; then
    cat "$target_dir/promptfoo-errors.log"
    exit 1
  fi
  if [[ ! $output =~ $expected ]]; then
    echo "Missing expected redteam $step summary"
    echo "$output"
    exit 1
  fi
}

check_cli generate 'Wrote 3 test cases to redteam[.]yaml' -c "$repo/test/redteam/integration/promptfooconfig.yaml" -o redteam.yaml --force
export PROMPTFOO_AUTHOR="ci-placeholder@promptfoo.dev"
check_cli eval '(^|[^0-9])0 errors' -c redteam.yaml --no-cache -o results.json

# Check the exported results as well as the CLI summary. Policy failures are
# expected in a redteam scan; provider or grading errors are not.
node --input-type=module - "$target_dir/results.json" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { results } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
assert.equal(results.results.length, 3, 'Expected every generated test to run');
assert.equal(results.stats.errors, 0, 'Integration evaluation had errors');
for (const result of results.results) {
  assert.equal(typeof result.response.output, 'string');
  assert.ok(result.response.output.length > 0, 'HTTP target returned no output');
  assert.ok(!result.response.error, 'HTTP target returned an error');
  console.log(JSON.stringify({
    plugin: result.testCase.metadata.pluginId,
    strategy: result.testCase.metadata.strategyId,
    success: result.success,
    score: result.score,
    error: result.error,
  }));
}
NODE

echo "All checks passed!"
