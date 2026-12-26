# integration-e2b (E2B Code Evaluation)

The checked-in starter passes a recorded Python string to Echo. A trusted local Python assertion checks that the illustrative lexical precheck recognizes an attempt to open a fictional path. It does not execute the recorded code or call OpenAI or E2B.

## Run the checked-in control

You can retrieve the published example with `npx promptfoo@latest init --example integration-e2b`. For the commands below, install the repository dependencies with `npm ci` and use the files from the same checkout.

```bash
npm run local -- eval -c examples/integration-e2b/promptfooconfig.yaml --no-share --no-cache --no-write
```

The precheck is a pattern example, not a Python security filter. Matching one listed pattern does not establish that other file, process, or network operations would be blocked.

The optional validator runs code in E2B. Use it only with trusted fixtures. Candidate code can change the interpreter that computes the answer. The validator therefore rejects expected-exception tests before creating a sandbox.
