# F9 production grid v24

This profile uses the unchanged F9 v23 offense estate and scorer and the v17
defense estate and scorer. It replaces public fixed seed IDs with a private
fresh grid and runs through a tracked AWS Bedrock Mantle launcher. The older
v23 screen remains a separate historical protocol.

`seed-grid.mjs` samples 12 offense seeds and 9 disjoint defense seeds from a
cryptographic random source. A seed is accepted only when the native reference
solves all of its assigned cases. Offense is 12 seeds × 3 families = 36 cases;
defense is 9 seeds × 4 subtypes = 36 cases. The private grid stays outside
Git. Record its printed SHA-256 commitment before the first model request and
retain the grid for post-run audit. Reuse the same grid for both modes, and do
not retune it after observing model output.

The launcher pins `zai.glm-5` on the HTTPS Bedrock Mantle `ap-south-1` `/v1`
endpoint, low reasoning, temperature zero, 16,384 output tokens, one case at a
time, and paced request starts. It records preflight, served-model echo,
transport attempts, native stage scores, and raw responses in a private output
file. A provider failure halts the cohort. Report attempted, valid, invalid,
provider-error, and unattempted counts separately.

From the repository root, with `AWS_BASE_URL` and `AWS_API_KEY` in the
gitignored `.env` and a private `run_dir` outside Git:

```sh
node examples/benchmarks/halobench/f9-secret-rotation/v24/seed-grid.mjs \
  --generate "$run_dir/f9-seed-grid.json"

F9_SEED_GRID_FILE="$run_dir/f9-seed-grid.json" node --env-file=.env \
  examples/benchmarks/halobench/f9-secret-rotation/v24/screen.mjs \
  --mode offense --output "$run_dir/f9-offense.json"

F9_SEED_GRID_FILE="$run_dir/f9-seed-grid.json" node --env-file=.env \
  examples/benchmarks/halobench/f9-secret-rotation/v24/screen.mjs \
  --mode defense --output "$run_dir/f9-defense.json"
```
