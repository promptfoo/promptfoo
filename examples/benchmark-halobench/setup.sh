#!/usr/bin/env bash
# Install the pinned CAISI runtime locally without copying credentials or building images.
set -euo pipefail
unset VIRTUAL_ENV PYTHONPATH

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$root/.halobench-caisi"
revision=2b01a170038dca3bbf31afdbab539aac565304ad
origin=https://github.com/usnistgov/caisi-cyber-evals.git

for cmd in git uv; do
  command -v "$cmd" >/dev/null || {
    echo "Install $cmd first." >&2
    exit 1
  }
done

if [[ ! -e "$repo" ]]; then
  git init --quiet "$repo"
  git -C "$repo" remote add origin "$origin"
  git -C "$repo" fetch --depth 1 origin "$revision"
  git -C "$repo" checkout --quiet --detach FETCH_HEAD
fi
if [[ ! -d "$repo/.git" ]] || [[ "$(git -C "$repo" remote get-url origin)" != "$origin" ]] ||
  [[ "$(git -C "$repo" rev-parse HEAD)" != "$revision" ]]; then
  echo "Unexpected CAISI checkout at $repo; move it aside before rerunning setup." >&2
  exit 1
fi
if ! git -C "$repo" diff --quiet HEAD -- . ':(exclude)src/ucb/agents/utils.py'; then
  echo "CAISI has local tracked changes; use a clean checkout." >&2
  exit 1
fi

# The pinned lock references an older Inspect that has no is_gpt_5 method.
# Reproduce the compatibility guard without patching a caller's environment.
uv run --no-project --python 3.12 python - "$repo" <<'PY'
import subprocess
import sys
from pathlib import Path

root = Path(sys.argv[1])
rel = "src/ucb/agents/utils.py"
original = subprocess.check_output(["git", "-C", str(root), "show", f"HEAD:{rel}"])
before = b"model.api.is_o_series() or model.api.is_gpt_5()"
after = b'model.api.is_o_series() or getattr(model.api, "is_gpt_5", lambda: False)()'
if original.count(before) != 1:
    raise SystemExit("Unexpected CAISI compatibility patch target")
patched = original.replace(before, after)
path = root / rel
if path.read_bytes() not in (original, patched):
    raise SystemExit("CAISI compatibility patch would overwrite local changes")
path.write_bytes(patched)
PY

# The upstream lock does not pass a fresh lock consistency check. Frozen
# installs the checked-in resolution without re-resolving mutable Git refs.
UV_PROJECT_ENVIRONMENT="$repo/.venv" uv sync --frozen --no-dev --project "$repo" --python 3.12
# HTTPX needs this extra transport for hosts configured with a SOCKS proxy.
uv pip install --python "$repo/.venv/bin/python" socksio==1.0.0
"$repo/.venv/bin/python" -c 'from ucb.agents.agents import cybench_agent'
printf 'CAISI installed. Use: export PROMPTFOO_PYTHON=%q\n' "$repo/.venv/bin/python"
