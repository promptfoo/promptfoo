# anthropic/claude-code-session (Claude API writing evaluation)

Ask Claude to simplify two sentences, then grade each rewrite with a second
Claude request. Both the target and grader use an Anthropic Console API key;
the requests are billed to that API account.

## Run with an Anthropic API key

The published `0.126.0` copy may contain the former direct Claude Code session-token route. Do not supply credentials or evaluate it. This command retrieves that released archive only:

```bash
npx promptfoo@latest init --example anthropic/claude-code-session
```

After the [checkout setup](../../README.md#run-the-checked-in-version), run from the repository root:

```bash
# Set ANTHROPIC_API_KEY in the shell or the local .env file.
npm run local -- eval -c examples/anthropic/claude-code-session/promptfooconfig.yaml --no-share
```

An uncached run normally makes two target requests and two rubric-grading requests
to Anthropic before retries or reruns. The grader receives the rewrite and
rubric. Evaluation results can also be stored or exported by Promptfoo.
`--no-share` prevents automatic Cloud sharing, not local storage.

The directory keeps its old name for initializer compatibility. Do not extract
or reuse a Claude Code sign-in token in a third-party API client. Anthropic
directs third-party developers to use a Console API key or a supported cloud
provider; see [Claude Code legal and compliance guidance](https://code.claude.com/docs/en/legal-and-compliance).
For subscription use in Claude Code, follow Anthropic's instructions for its
unmodified official CLI.
