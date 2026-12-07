# config-prompt-labels (Route labeled prompt groups)

Assign the `content_generation` prompt group to one Echo instance and `knowledge_base_query` to another. Each text file contains two prompt variants; two topics yield eight routed local cases. The query wording does not connect a knowledge base.

## Check the labeled prompts

The published `0.126.0` copy does not contain this checked-in Echo starter. Do not evaluate that released copy as this version. The following command retrieves the released copy only:

```bash
npx promptfoo@latest init --example config-prompt-labels
```

After the [checkout setup](../README.md#run-the-checked-in-version), run from the repository root:

```bash
npm run local -- eval -c examples/config-prompt-labels/promptfooconfig.yaml --no-share
```

The local assertion checks that each rendered prompt includes its topic. Replace the Echo instances only after choosing the intended recipients and credentials.
