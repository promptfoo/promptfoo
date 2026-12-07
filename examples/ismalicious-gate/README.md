# ismalicious-gate (External Security Gate Assertion)

Send three authored Echo outputs to the IsMalicious Gate API through a trusted asynchronous JavaScript assertion. Echo needs no model subscription, but each nonempty output can make one external scan request against the service's separate quota. The Gate service receives the full text and any configured source URL.

## Run the external gate scan

```sh
npx promptfoo@latest init --example ismalicious-gate
cd ismalicious-gate
```

Provide `ISMALICIOUS_API_KEY` and `ISMALICIOUS_API_SECRET` through an approved secret mechanism, then run:

```sh
npx promptfoo@latest eval --no-share --no-write --no-cache
```

If you use a separate untracked environment file, add `--env-file PATH`; it is unnecessary when the credentials are already in the shell. The assertion posts to `https://api.ismalicious.com/gate/scan` with `mode: fast`, a 15-second timeout, redirect rejection, and a 1 MiB serialized-request limit. Review the trusted `gate-assertion.cjs` before executing it.

Only a valid `allow` response without truncated link inspection passes. `warn`, `block`, missing credentials, timeout, HTTP errors, malformed responses, and unsupported output fail. The 1/0 score is a policy verdict, not confidence or proof that content is benign. A failure can therefore be the expected detector decision rather than a transport error. An evaluation assertion does not block a production action or undo a prior fetch. Local caches, exports, logs, and service retention require separate controls.
