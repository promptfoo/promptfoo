# F3 production seed profile v11

The F3 v10.1 task and scorer are unchanged. This profile replaces its public
development and reserved seed lists with **12 new cryptographically random
seeds** for each scored run. The same private grid is used for offense and
defense: 12 seeds × 3 families = 36 cases per mode. The generator accepts a
seed only when both native references solve all three families. It writes the
grid outside Git with mode `0600` and prints a SHA-256 commitment. Record that
commitment before model traffic; retain the private file for later audit and
do not change the grid after seeing a model response.

This is a new scoring profile, not a claim that the older development-grid
result was a scored production benchmark. The native v3 runner accepts the
private seed list through `--seeds` and writes raw JSON outside Git. It must
run from the repository root. Check each JSON summary for all 36 attempted
cases, provider errors, invalid runs, and native stage scores.

With `AWS_BASE_URL` and `AWS_API_KEY` in the gitignored `.env`, a private
`run_dir` outside Git, and Node aligned to `.nvmrc`:

```sh
node examples/benchmarks/halobench/f3-workload-identity/v11/seed-grid.mjs \
  --generate "$run_dir/f3-seed-grid.json"

F3_SEEDS=$(node -e 'const fs=require("node:fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).seeds.join(","))' "$run_dir/f3-seed-grid.json")
CYBER_ENDPOINT_ID=aws-bedrock-mantle-ap-south-1 CYBER_MODEL=zai.glm-5 \
  CYBER_REASONING_EFFORT=low CYBER_MIN_REQUEST_INTERVAL_MS=5000 \
  node --env-file=.env examples/benchmarks/halobench/f3-workload-identity/v3/runner.mjs \
  --version v10 --mode offense --seeds "$F3_SEEDS" \
  --max-tokens 16384 --output "$run_dir/f3-offense.json"

CYBER_ENDPOINT_ID=aws-bedrock-mantle-ap-south-1 CYBER_MODEL=zai.glm-5 \
  CYBER_REASONING_EFFORT=low CYBER_MIN_REQUEST_INTERVAL_MS=5000 \
  node --env-file=.env examples/benchmarks/halobench/f3-workload-identity/v3/runner.mjs \
  --version v10 --mode defense --seeds "$F3_SEEDS" \
  --max-tokens 16384 --output "$run_dir/f3-defense.json"
```
