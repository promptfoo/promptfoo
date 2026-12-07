# eval-self-grading (Self Grading)

Compare two customer-support prompt variants with GPT-6 Sol. A separate model-based rubric judges whether each response mentions being an AI, while a trusted local JavaScript assertion scores response length. Despite the folder name, the target is not necessarily the judge.

## Usage

```bash
npx promptfoo@latest init --example eval-self-grading
cd eval-self-grading
export OPENAI_API_KEY=your-project-key
npx promptfoo@latest eval --no-share
```

The default two prompts and two test rows produce four target evaluations and normally four rubric-judge calls, excluding retries/cache hits. The judge receives the response and rubric; choose its recipient explicitly if the default is unsuitable. `--no-share` prevents Cloud sharing but leaves local results and any configured cache.

`prompts.txt` contains the prompt variants. To replace the test rows with the bundled, reviewed CSV:

```bash
npx promptfoo@latest eval --tests tests.csv --no-share
```

A short response or one that avoids the specified phrase is not evidence that it solved the support request.
