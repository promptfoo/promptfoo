# javascript-grader-timeout (Bound CPU-Heavy JavaScript Grading)

An infinite loop inside a JavaScript assertion blocks the eval's Node.js event loop. A Promise timeout on that same thread cannot interrupt it. This example runs grading code in a child Node process and enforces a two-second deadline from the parent.

## Run the example

```sh
npx promptfoo@latest init --example javascript-grader-timeout
cd javascript-grader-timeout
npx promptfoo@latest eval --no-cache --max-concurrency 1 -o results.json
```

No API key or model calls are needed. Expect one pass and two assertion failures (exit code 100). The deliberately looping grader produces `Custom function threw error: Grader process exceeded its 2000 ms deadline` in the exported row. Promptfoo currently counts that thrown assertion error as a failed assertion, so inspect the error text: the timeout indicates a broken grader rather than an incorrect model answer.

Replace the fixture logic in `worker.cjs` with your grading computation. The parent passes the answer through stdin and expects a JSON grading result on stdout. Keep diagnostic logging on stderr. Adjust the deadline in `grader.cjs` for the expected workload; the timeout includes process startup. Each assertion starts a new process, adding overhead.

The wrapper launches Node directly without a shell, limits captured output, and kills the child on deadline. This is process lifetime control, not a security sandbox: grading code retains the user's filesystem and network permissions. It does not add a built-in JavaScript assertion timeout option, and it does not control child processes that a custom grader might itself start.
