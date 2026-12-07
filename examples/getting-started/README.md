# getting-started (Getting Started Example)

Compare GPT-6 Sol and GPT-6 Luna on French and Spanish translation prompts.

## Run the translation eval

```bash
npx promptfoo@latest init --example getting-started
cd getting-started
export OPENAI_API_KEY=your_openai_key
npx promptfoo@latest eval --no-share
```

The two test cases run against both models, producing four target rows when uncached. OpenAI receives the input sentences and requested languages; the `contains` and `icontains` assertions run locally without a model grader. These checks accept only the configured phrases, so a valid alternative translation can fail.

Promptfoo automatically reads a `.env` file in the current directory; use `--env-file path/to/file` to select another file, and keep credentials out of version control. Add `--no-cache` only when you need fresh paid requests. `--no-share` prevents automatic Cloud sharing, but results can still be saved locally. The commented Anthropic and Google targets require their respective credentials if enabled.
