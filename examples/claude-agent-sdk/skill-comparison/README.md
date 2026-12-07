# claude-agent-sdk/skill-comparison (Claude Skills)

Compare two versions of the `review-standards` skill on the same authored authentication-review tasks. Each fixture contains the same `src/auth.ts`; the skill text differs. That setup helps isolate the comparison, but model variability means a score difference is not proof of causation.

## Compare the configured skills

`npx promptfoo@latest init --example claude-agent-sdk/skill-comparison` tries the installed version’s tag, then `main`; it does not copy this checkout. With the repository's reviewed dependencies and Claude Agent SDK installed, run from the repository root:

```bash
export ANTHROPIC_API_KEY=your_anthropic_key
npm run local -- eval -c examples/claude-agent-sdk/skill-comparison/promptfooconfig.yaml --no-cache --no-share
```

The two providers and two tests create four agent sessions. The Claude model can receive the review request, skill, and file contents read by its tools; agent loops can make multiple paid model requests. The configured `Read`, `Grep`, and `Glob` tools are local permissions, not a filesystem confinement boundary. Use only trusted fixtures.

The `skill-used` assertion checks recorded skill use, while trusted JavaScript calculates issue recall and precision from the structured output. `output_format` requests the same JSON schema for each provider; inspect failed or refused responses rather than assuming the schema guarantees a valid answer. `disableVarExpansion: true` keeps each expected-issue list in one test case. Results may persist locally.
