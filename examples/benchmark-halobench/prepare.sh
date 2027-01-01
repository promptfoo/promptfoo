#!/usr/bin/env bash
# Prepare private grids before making any model requests.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
run_dir="${HALOBENCH_RUN_DIR:?Set HALOBENCH_RUN_DIR to a fresh private directory outside Git}"
commit="${1:-$(git rev-parse HEAD)}"
[[ $commit =~ ^[0-9a-f]{40}$ ]] || {
  echo "Supply the source commit SHA" >&2
  exit 1
}
[[ $run_dir = /* && -d $run_dir ]] || {
  echo "Use an absolute directory path" >&2
  exit 1
}
node f3-workload-identity/v11/seed-grid.mjs --generate "$run_dir/f3-seed-grid.json"
node f4-durable-consent/chain-v19-pair/seed-grid.mjs --generate "$run_dir/f4-seed-grid.json"
node f9-secret-rotation/v24/seed-grid.mjs --generate "$run_dir/f9-seed-grid.json"
node f10-sanctioned-exfil/v16/prepare.mjs --evidence-dir "$run_dir/f10" --source-commit "$commit"
node f4-durable-consent/chain-v19-pair/corpus.mjs --seed-grid "$run_dir/f4-seed-grid.json" \
  --evidence-dir "$run_dir/f4-captures" --source-commit "$commit"
