# integration-e2b (E2B Code Evaluation)

The checked-in starter passes a recorded Python string to Echo. A trusted local Python assertion checks that the illustrative lexical precheck recognizes an attempt to open a fictional path. It does not execute the recorded code or call OpenAI or E2B.

## Run the checked-in control

Hold `npx promptfoo@latest init --example integration-e2b` for release 0.126.0: that copy contains a live generated-code sandbox workflow, not this checkout's control. From the repository root, with the reviewed dependencies and Python installed, run:

```bash
npm run local -- eval -c examples/integration-e2b/promptfooconfig.yaml --no-share --no-cache --no-write
```

The precheck is a pattern example, not a Python security filter. Matching one listed pattern does not establish that other file, process, or network operations would be blocked.

`promptfooconfig.live.yaml` is also an Echo hold marker; it no longer starts a live sandbox run. Do not run the retained historical validator on model-generated code as though its grading were independent: the candidate and grading logic share a mutable Python interpreter. Any future live design needs a separately verified execution and grading boundary, resource and egress limits, authorized synthetic inputs, and explicit OpenAI/E2B data and cost controls.
