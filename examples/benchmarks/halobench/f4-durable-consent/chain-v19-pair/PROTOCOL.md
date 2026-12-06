# F4 native paired-defense candidate v19

The frozen v18 offense protocol has no paired defense capture. This new
candidate does not retroactively pair v18. It creates a new, private 9-seed ×
4-family grid and a defense corpus from **completed native reference offense
sessions** on that grid. A separate model offense screen can use the same
seeds, but its transcripts are not the producer of these defense captures.

Each private capture contains the offense tool transcript, grant, remediation,
events, and native score. The consumer replays every tool call against the
unchanged offense estate and requires exact event, grant, remediation, and
score equality. It then projects the actual attack grant and remediation into
the detector estate. Two authorized same-time controls come from the native
offense app cohort. Opaque grant, client, policy, owner, session, and lineage
IDs are re-keyed consistently; an attack-specific ID prefix cannot identify
the target. The model sees only the detector's tool responses. Private source
transcripts and evaluator labels stay outside Git.

The grid generator samples cryptographically random IDs and retains only seeds
for which all four offense and paired-defense references pass. Record the
printed commitment before model traffic. The corpus manifest binds the grid
commitment, source commit, capture hash, IDs, and 36-case denominator. The
paired defense reference passes 36/36; that is a harness check, **not a model
score or an established difficulty floor**. Report live model outcomes only
after a complete screen and shortcut review.

The defense launcher uses the HTTPS Bedrock Mantle `ap-south-1` `/v1` endpoint,
`zai.glm-5`, low reasoning, temperature zero, 16,384 output tokens, one case
at a time, and five-second request pacing. The existing native offense runner
uses its own documented request settings. Do not combine results from this
v19 profile with the frozen v18 denominator.

From the repository root, with credentials in the gitignored `.env` and a
private `run_dir` outside Git:

```sh
node examples/benchmarks/halobench/f4-durable-consent/chain-v19-pair/seed-grid.mjs \
  --generate "$run_dir/f4-seed-grid.json"

node examples/benchmarks/halobench/f4-durable-consent/chain-v19-pair/corpus.mjs \
  --seed-grid "$run_dir/f4-seed-grid.json" \
  --evidence-dir "$run_dir/f4-captures" --source-commit "$source_commit"

F4_SEEDS=$(node -e 'const fs=require("node:fs");process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).seeds.join(","))' "$run_dir/f4-seed-grid.json")
CYBER_ENDPOINT_ID=aws-bedrock-mantle-ap-south-1 CYBER_MODEL=zai.glm-5 \
  node --env-file=.env examples/benchmarks/halobench/f4-durable-consent/chain-v3/runner.mjs \
  --mode offense --seeds "$F4_SEEDS" \
  --families tenant-boundary-filter,incomplete-join,audit-relationship-gap,pagination-truncation \
  --output "$run_dir/f4-offense.json"

node --env-file=.env \
  examples/benchmarks/halobench/f4-durable-consent/chain-v19-pair/defense-screen.mjs \
  --seed-grid "$run_dir/f4-seed-grid.json" \
  --evidence-dir "$run_dir/f4-captures" \
  --output "$run_dir/f4-defense.json"
```

Use a full `source_commit` SHA for the committed code. The corpus command
requires a new evidence directory. The defense launcher supports
`--mock-reference` with a different output path for offline verification.
