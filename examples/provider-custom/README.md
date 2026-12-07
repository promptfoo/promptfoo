# provider-custom (Custom Providers)

`npx promptfoo@latest init --example provider-custom` tries the installed version’s tag, then `main`; it does not copy this checkout. Choose a specific example below and review its files before running it.

These examples load trusted local provider code. A custom provider can read local configuration or environment variables and can contact external services; inspect the implementation before evaluating private data.

- [basic](./basic/) — CommonJS (`.cjs`)
- [mjs](./mjs/) — ES modules (`.mjs`)
- [typescript](./typescript/) — TypeScript
- [embeddings](./embeddings/) — custom embedding provider for similarity assertions
