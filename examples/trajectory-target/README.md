# trajectory-target (Check which meeting changed)

All three runs say “Moved M-42 to 14:00 UTC.” Only one trace shows the
requested change exactly once. The provider simulates tool calls locally.
It never contacts a calendar, a model, or a remote trace collector.

## Run the example

```sh
npx promptfoo@latest init --example trajectory-target
cd trajectory-target
npx promptfoo@latest eval --no-cache
```

Use a free loopback port 4318. After setup the evaluation needs no credentials.
For offline runs, use an installed CLI with `promptfoo eval --no-cache`
and set `PROMPTFOO_DISABLE_UPDATE=true` and `PROMPTFOO_DISABLE_TELEMETRY=true`
in your environment. The `npx` setup commands may contact npm.

## Expected results

The command intentionally returns a failing status for the two negative controls.

| Fixture      | Answer | Exact tool sequence | Exact move arguments |
| ------------ | ------ | ------------------- | -------------------- |
| correct      | Pass   | Pass                | Pass                 |
| wrong-target | Pass   | Pass                | Fail                 |
| duplicate    | Pass   | Fail                | Pass                 |

The wrong-target fixture looks up M-42 and moves M-24. Checking the tool
names alone misses this. The duplicate fixture moves M-42 twice. An argument
match only needs one matching call, so the sequence check catches the extra
write. To see a green run, keep just the first test in the YAML file.
