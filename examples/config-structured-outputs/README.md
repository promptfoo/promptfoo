# config-structured-outputs (Multi-Provider Structured Outputs)

This is a multi-provider schema comparison. The checked-in matrix has two prompt formats, four provider entries, and two test rows, so an unfiltered run can make sixteen hosted target requests before retries. OpenAI, Azure, and Anthropic receive the prompts associated with their selected entries; any configured grader is a separate recipient.

## Run the structured-output configuration

```bash
npx promptfoo@latest init --example config-structured-outputs
cd config-structured-outputs
```

Start by selecting one approved provider, endpoint, model version, and case. Verify its supported schema format and reasoning parameters, then validate the returned object with a local assertion. A `strict` request option is not a guarantee that transport errors, refusals, unsupported schemas, or every model response will produce the expected object. Disable result sharing and inspect errors and expected graded coverage before expanding the matrix.
