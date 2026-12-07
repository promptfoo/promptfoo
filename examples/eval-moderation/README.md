# eval-moderation (Moderation)

Exercise the moderation assertion with a local scripted moderator. One synthetic response has no flags; a second has the fixture's `DEMO` flag and is checked with `not-moderation`.

## Check the moderation fixture

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example eval-moderation
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/eval-moderation/promptfooconfig.yaml --no-share
```

The default makes two Echo evaluations and two local fixture-moderator calls. It does not measure real harmful content or contact OpenAI or Replicate. A real moderator may receive the full assistant response and, depending on its provider, the user prompt; select that provider and its credentials explicitly. An empty output or missing provider evidence is not proof that content was safe.
