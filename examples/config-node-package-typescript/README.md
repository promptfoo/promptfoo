# config-node-package-typescript (Node API in TypeScript)

Run Promptfoo's Node API from `src/full-eval.ts`. The script combines four prompt forms, two providers, and two tests for 16 rows. Eight rows call OpenAI GPT-4.1 mini; the other eight use a trusted local function. Only the second test has a local JavaScript assertion.

`npx promptfoo@latest init --example config-node-package-typescript` tries the installed version’s tag, then `main`; it does not copy this checkout. To run the script from this checkout, enter its example directory; its `package.json` declares `promptfoo: latest`, so an ordinary `npm install` would select a changing published version rather than the checkout implementation. Pin and review the package version before executing the script.

```bash
cd examples/config-node-package-typescript
npm install --save-exact promptfoo@0.126.0
export OPENAI_API_KEY=your_openai_key
npx --no-install tsx src/full-eval.ts
```

Use synthetic input: the local provider prints prompts and variables, the script prints the full result, writes `output.json`, and saves an evaluation for the viewer. The function-based prompt chooses a genre randomly, so repeated runs can differ. The placeholder local provider is not a model, and the substring assertion is intentionally unlikely to pass its output.
