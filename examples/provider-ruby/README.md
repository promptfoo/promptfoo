# provider-ruby (Ruby Provider and Assertions)

Execute trusted Ruby provider and assertion code locally. Both configured provider functions send the rendered prompt to OpenAI Chat Completions; the second appends an all-caps instruction. Three cases across two functions can produce six paid target requests, plus up to four separate model-rubric grading calls. Ruby assertions and the local keyword check do not introduce a model judge.

## Run the trusted Ruby code

```bash
npx promptfoo@latest init --example provider-ruby
cd provider-ruby
export OPENAI_API_KEY=your-key
npx promptfoo@latest eval -c promptfooconfig.yaml --no-share
```

The example uses Ruby's standard `net/http` and `json` libraries. Review `provider.rb` and `assert.rb` before execution: local extensions run with your process permissions. OpenAI receives prompts, the selected grader can receive outputs and rubrics, and local results may retain them.
