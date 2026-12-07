# provider-quiverai (Held QuiverAI Recipes)

The generation, vectorization, and pipeline configurations each run one authored Echo marker check. They do not call QuiverAI, OpenAI, or a grader, acquire images, or establish SVG quality.

## Run the Echo controls

`npx promptfoo@latest init --example provider-quiverai` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. With the [source-checkout prerequisites](../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
npm run local -- eval -c examples/provider-quiverai/promptfooconfig.yaml --no-cache --no-share --no-write
```

The historical Arrow 1.1 and 1.1 Max routes have not been verified against the current service, schemas, or terms. Do not run `pipeline-provider.js` until its destinations, redirect policy, response limits, errors, model IDs, and storage have been reviewed. Each historical invocation sends a prompt to OpenAI, sends the returned raster bytes to QuiverAI, and returns raw raster data in the evaluation response. An added rubric could send SVG markup to a separate grader; markup alone does not let that grader compare the source raster visually. XML parsing checks syntax, not SVG safety or image quality.

Check the [QuiverAI API documentation](https://docs.quiver.ai) and [Promptfoo provider guide](https://www.promptfoo.dev/docs/providers/quiverai/) before constructing a new, bounded configuration. Review current prices and terms at the service rather than relying on historical credit figures.
