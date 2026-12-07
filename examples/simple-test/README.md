# simple-test (Simple Test)

Run five inline test cases against an OpenAI chat model. The suite includes local equality, substring, JSON, JavaScript, and Python checks, plus a similarity assertion and an LLM rubric.

## Run the example suite

```bash
npx promptfoo@latest init --example simple-test
cd simple-test
```

Set `OPENAI_API_KEY`, review the default grading providers, then run:

```bash
npx promptfoo@latest eval --no-share
```

An uncached run has five target rows, up to two logical embedding requests for the similarity check, and one rubric-grader request. The target receives the prompts; the embedding provider receives response/reference text, and the rubric grader receives grading context. Local JavaScript and Python assertions execute trusted code. The config also requests a local CSV export; `--no-share` does not disable that export, local results, or caches.

Use CSV test files only after reviewing them as trusted configuration input. Loading external rows is not a sandbox and can trigger special file references or template expansion.
