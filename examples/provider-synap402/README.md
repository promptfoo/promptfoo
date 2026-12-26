# provider-synap402 (Synap402)

Compare two Synap402 chat models and grade a rubric assertion with Synap402 itself, using Promptfoo's OpenAI-compatible provider.

## Usage

```bash
npx promptfoo@latest init --example provider-synap402
cd provider-synap402
```

Create a key on your [Synap402 account page](https://synap402.com/account) and set `SYNAP_API_KEY` in your environment. Then run:

```bash
npx promptfoo@latest eval
```

`qwen3-coder-30b` is covered by the [free tier](https://synap402.com/free); `gpt-oss-20b` and the rubric grader draw on credits. `gpt-oss-20b` returns a separate reasoning field, so `showThinking: false` keeps that text out of the graded answer.

For current model IDs, see the [Synap402 catalog](https://synap402.com/models) or `GET https://synap402.com/v1/models`. See the [provider guide](https://www.promptfoo.dev/docs/providers/synap402/) for configuration details.
